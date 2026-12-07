import fs from 'node:fs';
import path from 'node:path';
import {
  SAFE_SCOPE_KEY_RE,
  pluginLogger,
  writeJsonAtomic,
  type Context,
  type PersonaEvolutionRecord,
  type PersonaRecord,
  type PersonaStore,
  type PluginConfigSchema,
  type ToolSpec,
  type UnifiedMessageEvent,
  type WebuiRequest,
  type WebuiResponse,
  type WebuiService,
} from '#kenshio/sdk';
import { BLOCK_START, lineDiff, writeBlock } from './block.ts';

interface EvolutionSnapshot {
  evolutionId: string;
  personaId: string;
  previousBody: string;
  previousRevision: number;
  proposedBody: string;
  decidedBy: string;
  decidedAt: number;
}

type PersonaDeletionStore = PersonaStore & {
  delete(id: string, options?: { force?: boolean }):
    | { ok: true; id: string; affectedSessions: number; deletedEvolutions: number }
    | { ok: false; code: string; error: string; affectedSessions: number };
};

const PERSONA_ID_RE = /^[a-zA-Z0-9_.-]{1,64}$/;
const LEGACY_PERSONA_SESSION_RE = /^(?:group|private):[A-Za-z0-9_.:@-]+$/;

interface ToolSource {
  id: string;
  label: string;
  kind: 'builtin' | 'plugin' | 'mcp' | 'skill';
  enabled: boolean;
  tools: Array<{ name: string; description: string; enabled: boolean }>;
}

function rejectRequest(res: WebuiResponse, status: number, error: string): unknown {
  const result = { ok: false, error };
  if (res?.writeHead) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end?.(JSON.stringify(result));
    return;
  }
  return result;
}

function personaToolSources(ctx: Context): ToolSource[] {
  const manager = ctx.get('pluginManager') as {
    listDetailed?: () => Array<{
      id: string;
      name: string;
      isCore?: boolean;
      enabled: boolean;
      status?: string;
      schema?: { title?: string };
    }>;
  } | undefined;
  const metadata = manager?.listDetailed?.() ?? [];
  const groups = new Map<string, ToolSource>();
  for (const tool of ctx.pipeline.listTools()) {
    const source = metadata.find((item) => item.id === tool.plugin || item.name === tool.plugin);
    const enabled = source?.enabled !== false && (source?.status === undefined || source.status === 'running');
    const kind = tool.plugin === 'ext-mcp-skills' && tool.name.startsWith('mcp_')
      ? 'mcp'
      : tool.plugin === 'ext-mcp-skills' && tool.name === 'load_skill'
        ? 'skill'
        : source?.isCore || tool.plugin === 'anonymous' || tool.plugin === 'kernel'
          ? 'builtin'
          : 'plugin';
    const id = kind === 'plugin' ? `plugin:${source?.id ?? tool.plugin}` : kind;
    let group = groups.get(id);
    if (!group) {
      group = {
        id,
        label: kind === 'builtin' ? '内置工具' : kind === 'mcp' ? 'MCP' : kind === 'skill' ? '技能' : source?.schema?.title ?? tool.plugin,
        kind,
        enabled,
        tools: [],
      };
      groups.set(id, group);
    }
    group.enabled ||= enabled;
    group.tools.push({ name: tool.name, description: tool.spec.description, enabled: enabled && tool.policy?.enabled !== false });
  }
  return [...groups.values()];
}

export const name = 'ext-persona-evolve';
export const inject: string[] = ['pipeline', 'cognitive'];

export const schema: PluginConfigSchema = {
  title: '人格自学习迭代（SQLite 受控区块）',
  fields: {
    enabled: { type: 'boolean', label: '启用', default: true },
    maxBlockChars: {
      type: 'number',
      label: '受控区块最大字数',
      default: 1200,
      slider: { min: 100, max: 4000, step: 100 },
    },
  },
};

/** 人格仓库只经 ctx.cognitive 提供；插件侧不落任何旧格式 JSON 副本。 */
export function cognitivePersonaStore(ctx: Context): PersonaStore | undefined {
  return ctx.get('cognitive')?.personas;
}

/**
 * 生成候选：把内容写进 IRIS_EVOLUTION 受控区块，比较前后差异后登记为 pending revision。
 * 这里只登记，不修改人格正文；真正的应用在审批通过后由 PersonaStore 事务完成。
 */
export function proposeCognitive(
  store: PersonaStore,
  input: {
    personaId?: string;
    block?: string;
    goal?: string;
    profile?: unknown;
    confidence?: number;
    review?: string;
    maxBlockChars: number;
  },
): string {
  const persona = input.personaId ? store.get(input.personaId) : store.getDefault();
  if (!persona) return input.personaId ? `找不到人格 ${input.personaId}。` : '还没有默认角色。';

  const block = String(input.block ?? '').trim();
  if (!block) return '候选内容为空。';
  if (block.length > input.maxBlockChars) {
    return `候选内容过长（${block.length} > ${input.maxBlockChars}），请压缩。`;
  }

  let after = '';
  try {
    after = writeBlock(persona.body, block);
  } catch (error) {
    return `受控区块写入失败：${error instanceof Error ? error.message : '标记畸形'}`;
  }
  if (after === persona.body) return '候选与当前受控区块一致，无需变更。';

  const evolution = store.proposeEvolution({
    personaId: persona.id,
    proposedBody: after,
    baseRevision: persona.revision,
    ...(input.goal ? { rationale: input.goal } : {}),
  });

  return [
    `候选已登记：${evolution.id}（人格 ${persona.name} / ${persona.id}）`,
    '差异：',
    ...lineDiff(persona.body, after).map((line) => `  ${line}`),
    `审批：/persona-evolve-decide ${evolution.id} approve|reject（需 Bot 管理员 + 审批通道）`,
  ].join('\n');
}

/**
 * 审批裁决：只有 `allowed-once` 才落盘应用，其余结果一律不修改正文（fail-closed）。
 * 审批请求失败/无通道时不静默通过。
 */
export async function decideCognitive(
  store: PersonaStore,
  evolutionId: string,
  ctx: Context,
  event: UnifiedMessageEvent | undefined,
  decision?: string,
  onApplied?: (evolution: PersonaEvolutionRecord, before: PersonaRecord | undefined) => void,
): Promise<string> {
  const evolution = store.listEvolutions().find((item) => item.id === evolutionId);
  if (!evolution) return `revision ${evolutionId || ''} 不存在。`;
  if (evolution.status !== 'pending') return `revision ${evolution.id} 已处理（${evolution.status}）。`;

  if (decision === 'reject') {
    store.decideEvolution(evolution.id, 'rejected');
    return `已驳回 ${evolution.id}。`;
  }

  const approval = ctx.get('approval');
  if (!approval) return '没有审批通道，已拒绝（fail-closed），请在控制台启用审批。';

  const outcome = await approval.request({
    action: 'persona-apply',
    summary: `应用人格变更 ${evolution.id}（IRIS_EVOLUTION）`,
    sessionId: event?.sessionId ?? 'system',
    details: `baseRevision=${evolution.baseRevision}`,
  });

  if (outcome === 'unavailable') {
    return `审批服务不可用（unavailable），未应用 ${evolution.id}；请检查审批通道后重试。`;
  }

  if (outcome !== 'allowed-once') {
    try {
      store.decideEvolution(evolution.id, outcome);
    } catch {
      // 并发裁决/记录已落盘时保持现状。
    }
    return `审批未通过（${outcome}），未应用 ${evolution.id}。`;
  }

  try {
    const before = store.get(evolution.personaId);
    store.decideEvolution(evolution.id, 'allowed-once');
    try {
      onApplied?.(evolution, before);
    } catch {
      // 快照写失败不回滚已应用的正文；由路由层记录日志
    }
    return `已通过审批并应用 ${evolution.id}（人格 ${evolution.personaId}）。`;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `人格内容在候选生成后被修改过（冲突），已停止应用：${message}`;
  }
}

function proposalView(store: PersonaStore, record: import('#kenshio/sdk').PersonaEvolutionRecord): Record<string, unknown> {
  const persona = store.get(record.personaId);
  return {
    ...record,
    personaName: persona?.name ?? record.personaId,
    currentBody: persona?.body ?? '',
    proposedBody: record.proposedBody,
    blockContent: (() => {
      const start = record.proposedBody.indexOf(BLOCK_START);
      return start >= 0 ? record.proposedBody.slice(start + BLOCK_START.length).replace(/<!-- IRIS_EVOLUTION_END -->[\s\S]*$/, '').trim() : '';
    })(),
  };
}

function proposalRecord(
  store: PersonaStore,
  input: { personaId?: string; block: string; goal?: string; maxBlockChars: number },
): { ok: true; record: import('#kenshio/sdk').PersonaEvolutionRecord } | { ok: false; error: string } {
  const persona = input.personaId ? store.get(input.personaId) : store.getDefault();
  if (!persona) return { ok: false, error: input.personaId ? `找不到人格 ${input.personaId}。` : '还没有默认角色。' };
  const block = String(input.block ?? '').trim();
  if (!block) return { ok: false, error: '候选内容不能为空。' };
  if (block.length > input.maxBlockChars) return { ok: false, error: `候选内容过长（${block.length} > ${input.maxBlockChars}），请压缩。` };
  let after = '';
  try {
    after = writeBlock(persona.body, block);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : '人格受控区块标记畸形，无法写入。' };
  }
  if (after === persona.body) return { ok: false, error: '候选与当前受控区块一致，无需变更。' };
  const record = store.proposeEvolution({
    personaId: persona.id,
    proposedBody: after,
    baseRevision: persona.revision,
    ...(input.goal ? { rationale: input.goal } : {}),
  });
  return { ok: true, record };
}

export function apply(ctx: Context, config: Record<string, unknown> = {}): void {
  if (config.enabled === false) return;

  const log = pluginLogger(ctx, name);
  const maxBlockChars = Math.max(100, Math.min(4000, Number(config.maxBlockChars) || 1200));
  const store = () => cognitivePersonaStore(ctx);
  if (!store()) {
    log.warn('ctx.cognitive.personas 未提供，人格演化工具不注册');
    return;
  }
  const storeDir = path.join(
    typeof config.__dataDir === 'string' ? config.__dataDir : path.resolve('data'),
    'plugin-data',
    'ext-persona-evolve',
  );
  const snapshotsFile = path.join(storeDir, 'evolution-snapshots.json');
  let snapshots: EvolutionSnapshot[] = [];
  try {
    const raw = JSON.parse(fs.readFileSync(snapshotsFile, 'utf8')) as unknown;
    if (Array.isArray(raw)) {
      snapshots = raw.filter((item): item is EvolutionSnapshot => Boolean(item && typeof item === 'object'
        && typeof (item as EvolutionSnapshot).evolutionId === 'string'
        && typeof (item as EvolutionSnapshot).personaId === 'string'
        && typeof (item as EvolutionSnapshot).previousBody === 'string'
        && typeof (item as EvolutionSnapshot).proposedBody === 'string'
        && Number.isSafeInteger((item as EvolutionSnapshot).previousRevision)
        && (item as EvolutionSnapshot).previousRevision >= 1)).slice(-200);
    }
  } catch { /* first run */ }
  const saveSnapshots = (): void => {
    try {
      fs.mkdirSync(storeDir, { recursive: true });
      writeJsonAtomic(snapshotsFile, snapshots.slice(-200));
    } catch (error) {
      log.error('保存人格演化快照失败', error);
    }
  };
  const rememberSnapshot = (evolution: PersonaEvolutionRecord, before: PersonaRecord | undefined, decidedBy: string): void => {
    if (!before) return;
    snapshots = snapshots.filter((item) => item.evolutionId !== evolution.id);
    snapshots.push({
      evolutionId: evolution.id,
      personaId: evolution.personaId,
      previousBody: before.body,
      previousRevision: before.revision,
      proposedBody: evolution.proposedBody,
      decidedBy,
      decidedAt: Date.now(),
    });
    if (snapshots.length > 200) snapshots.splice(0, snapshots.length - 200);
    saveSnapshots();
  };

  const tools: ToolSpec[] = [
    {
      name: 'persona_evolve_propose',
      slashCommand: 'persona-evolve',
      scope: 'all',
      adminOnly: true,
      timeoutMs: 10_000,
      description: '提交一条 IRIS_EVOLUTION 受控区块候选，等待人工审批',
      parameters: {
        type: 'object',
        required: ['block'],
        properties: {
          input: { type: 'string', description: '斜杠命令原始参数（/persona-evolve <文本> 或 @personaId <文本>）' },
          personaId: { type: 'string' },
          block: { type: 'string' },
          goal: { type: 'string' },
          profile: { type: 'object' },
          confidence: { type: 'number' },
          review: { type: 'string' },
        },
      },
      async execute(input) {
        const personaStore = store();
        if (!personaStore) return '人格仓库不可用。';
        const raw = typeof input.input === 'string' ? input.input.trim() : '';
        let personaId = typeof input.personaId === 'string' ? input.personaId : '';
        let block = typeof input.block === 'string' ? input.block : '';
        if (!block && raw) {
          const targeted = /^@([a-zA-Z0-9_.-]+)\s+([\s\S]+)$/.exec(raw);
          if (targeted) {
            personaId = targeted[1]!;
            block = targeted[2]!.trim();
          } else {
            block = raw;
          }
        }
        return proposeCognitive(personaStore, {
          ...(personaId ? { personaId } : {}),
          block,
          ...(typeof input.goal === 'string' ? { goal: input.goal } : {}),
          ...(input.profile !== undefined ? { profile: input.profile } : {}),
          ...(typeof input.confidence === 'number' ? { confidence: input.confidence } : {}),
          ...(typeof input.review === 'string' ? { review: input.review } : {}),
          maxBlockChars,
        });
      },
    },
    {
      name: 'persona_evolve_decide',
      slashCommand: 'persona-evolve-decide',
      scope: 'all',
      adminOnly: true,
      timeoutMs: 10_000,
      description: '审批/驳回一条 IRIS_EVOLUTION 候选（仅 allowed-once 应用）',
      parameters: {
        type: 'object',
        required: ['id'],
        properties: {
          input: { type: 'string', description: '斜杠命令原始参数：<id> <approve|reject>' },
          id: { type: 'string' },
          decision: { type: 'string', enum: ['approve', 'reject'] },
        },
      },
      async execute(input, call) {
        const personaStore = store();
        if (!personaStore) return '人格仓库不可用。';
        const raw = typeof input.input === 'string' ? input.input.trim() : '';
        const parts = raw.split(/\s+/).filter(Boolean);
        const evolutionId = typeof input.id === 'string' && input.id.trim() ? input.id.trim() : parts[0] ?? '';
        const decision = typeof input.decision === 'string' && input.decision.trim()
          ? input.decision.trim()
          : parts[1] ?? 'approve';
        return decideCognitive(
          personaStore,
          evolutionId,
          ctx,
          call.event as UnifiedMessageEvent | undefined,
          decision,
          (evolution, before) => rememberSnapshot(
            evolution,
            before,
            call.event?.senderId ? `chat:${call.event.senderId}` : 'approval',
          ),
        );
      },
    },
    {
      name: 'persona_evolve_list',
      slashCommand: 'persona-evolve-list',
      scope: 'all',
      adminOnly: true,
      timeoutMs: 10_000,
      description: '列出待审/已应用的人格演化记录',
      parameters: { type: 'object', properties: {} },
      async execute() {
        const personaStore = store();
        if (!personaStore) return '人格仓库不可用。';
        return (
          personaStore
            .listEvolutions()
            .slice(0, 30)
            .map((item) => `${item.id} · ${item.personaId} · ${item.status}`)
            .join('\n') || '暂无演化记录'
        );
      },
    },
  ];

  ctx.pipeline.registerTool({
    name: 'persona_evolution_submit',
    scope: 'all',
    adminOnly: true,
    description: '内部/控制台：提交一条人格演化候选（不会直接改正文，等待审批）',
    timeoutMs: 10_000,
    parameters: {
      type: 'object', required: ['block'],
      properties: {
        personaId: { type: 'string' }, block: { type: 'string' }, goal: { type: 'string' },
        profile: { type: 'object' }, confidence: { type: 'number' }, review: { type: 'string' },
      },
    },
    async execute(input) {
      const personaStore = store();
      if (!personaStore) return '人格仓库不可用。';
      const result = proposalRecord(personaStore, {
        ...(typeof input.personaId === 'string' ? { personaId: input.personaId } : {}),
        block: typeof input.block === 'string' ? input.block : '',
        ...(typeof input.goal === 'string' ? { goal: input.goal } : {}),
        maxBlockChars,
      });
      return result.ok ? `候选已登记：${result.record.id}（等待审批）` : `提交失败：${result.error}`;
    },
  });

  for (const tool of tools) ctx.pipeline.registerTool(tool);
  ctx.on('persona/evolution-submit', (request) => {
    const personaStore = store();
    if (!personaStore) { request.reply('人格仓库不可用。'); return; }
    const result = proposalRecord(personaStore, {
      ...(typeof request.input.personaId === 'string' ? { personaId: request.input.personaId } : {}),
      block: typeof request.input.block === 'string' ? request.input.block : '',
      ...(typeof request.input.goal === 'string' ? { goal: request.input.goal } : {}),
      maxBlockChars,
    });
    request.reply(result.ok ? `候选已登记：${result.record.id}（等待审批）` : `提交失败：${result.error}`);
  });

  const webui = ctx.get('webui') as WebuiService | undefined;
  if (!webui) return;
  webui.registerPage({
    pluginName: name,
    title: '人格演化与学习',
    group: 'extension',
    icon: '🧬',
    tooltip: '人格提案审批、红绿 Diff 与群聊风格学习',
    view: 'persona-center',
  });

  const route = (method: string, subPath: string, handler: (req: WebuiRequest, res: WebuiResponse) => unknown): void => {
    webui.registerRoute(name, method, subPath, async (req, res: WebuiResponse) => {
      try {
        return await handler(req, res);
      } catch (error) {
        log.error('人格演化路由失败', error);
        const message = '人格演化操作失败，请稍后重试；若持续失败请查看服务端日志。';
        if (res?.writeHead) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end?.(JSON.stringify({ ok: false, error: message }));
          return;
        }
        return { ok: false, error: message };
      }
    });
  };

  route('GET', '/proposals', (req) => {
    const personaStore = store();
    if (!personaStore) return { ok: false, error: '人格仓库未就绪。' };
    const status = String(req.query?.status ?? '').trim();
    if (status && !['pending', 'approved', 'rejected', 'cancelled'].includes(status)) {
      return { ok: false, error: 'status 仅支持 pending/approved/rejected/cancelled。' };
    }
    const q = String(req.query?.q ?? '').trim().toLowerCase();
    const limit = Math.max(1, Math.min(50, Number(req.query?.limit) || 20));
    const offset = Math.max(0, Number(req.query?.offset) || 0);
    const records = personaStore.listEvolutions(undefined, status ? status as 'pending' | 'approved' | 'rejected' | 'cancelled' : undefined);
    const counts = { pending: 0, approved: 0, rejected: 0, cancelled: 0 };
    for (const record of personaStore.listEvolutions()) {
      if (record.status in counts) counts[record.status] += 1;
    }
    const all = records
      .map((item) => proposalView(personaStore, item))
      .filter((item) => !q || [
        String(item.id ?? ''), String(item.personaId ?? ''), String(item.personaName ?? ''),
        String(item.rationale ?? ''), String(item.status ?? ''),
      ].some((value) => value.toLowerCase().includes(q)));
    return {
      ok: true,
      proposals: all.slice(offset, offset + limit),
      total: all.length,
      counts,
      limit,
      offset,
      personas: personaStore.list().map((persona) => ({ id: persona.id, name: persona.name, revision: persona.revision })),
    };
  });

  route('POST', '/proposals', (req) => {
    const personaStore = store();
    if (!personaStore) return { ok: false, error: '人格仓库未就绪。' };
    const body = req.body ?? {};
    const result = proposalRecord(personaStore, {
      ...(typeof body.personaId === 'string' ? { personaId: body.personaId } : {}),
      block: String(body.block ?? ''),
      ...(typeof body.goal === 'string' ? { goal: body.goal } : {}),
      maxBlockChars,
    });
    return result.ok ? { ok: true, proposal: proposalView(personaStore, result.record) } : { ok: false, error: result.error };
  });

  route('POST', '/proposals/:id/decide', (req) => {
    const personaStore = store();
    if (!personaStore) return { ok: false, error: '人格仓库未就绪。' };
    const id = String(req.params?.id ?? '').trim();
    const decision = String(req.body?.decision ?? '').trim();
    if (!id) return { ok: false, error: '缺少提案 ID。' };
    if (decision !== 'approve' && decision !== 'reject') return { ok: false, error: 'decision 仅支持 approve/reject。' };
    const note = String(req.body?.note ?? '').trim();
    try {
      const evolution = personaStore.listEvolutions().find((item) => item.id === id);
      if (!evolution) return { ok: false, error: `提案 ${id} 不存在。` };
      if (evolution.status !== 'pending') return { ok: false, error: `提案已处理（${evolution.status}）。` };
      const before = personaStore.get(evolution.personaId);
      const record = personaStore.decideEvolution(id, decision === 'approve' ? 'allowed-once' : 'rejected', note);
      if (decision === 'approve') {
        rememberSnapshot(record, before, String(req.body?.decidedBy ?? 'webui').slice(0, 80));
      }
      return { ok: true, proposal: proposalView(personaStore, record) };
    } catch (error) {
      console.error('[ext-persona-evolve] decide failed', error);
      return { ok: false, error: '裁决失败，请刷新提案后重试；若持续失败请查看服务端日志。' };
    }
  });

  route('GET', '/personas', (req) => {
    const personaStore = store();
    if (!personaStore) return { ok: false, error: '人格仓库未就绪。' };
    const scopeKey = typeof req.query?.scopeKey === 'string' ? req.query.scopeKey : '';
    const bound = scopeKey ? personaStore.personaForSession(scopeKey) : undefined;
    const personas = personaStore.list();
    return {
      ok: true,
      personas,
      defaultPersonaId: personas.find((persona) => persona.isDefault)?.id ?? null,
      toolSources: personaToolSources(ctx),
      bindings: personaStore.listBindings(),
      ...(scopeKey ? { scopeKey, boundPersona: bound ? { id: bound.id, name: bound.name } : null } : {}),
    };
  });

  const savePersona = (req: WebuiRequest, res: WebuiResponse): unknown => {
    const personaStore = store();
    if (!personaStore) return { ok: false, error: '人格仓库未就绪。' };
    const body = req.body ?? {};
    const id = String(body.id ?? '').trim();
    const name = String(body.name ?? '').trim();
    const text = String(body.body ?? '');
    if (!name || name.length > 64) return { ok: false, error: '人格名称不能为空且不超过 64 字。' };
    if (!text.trim() || text.length > 200_000) return { ok: false, error: '人格正文不能为空且不超过 200000 字。' };
    if (id && !PERSONA_ID_RE.test(id)) return { ok: false, error: '人格 ID 只允许字母/数字/._-（1–64 字）。' };
    const settings: Pick<Partial<PersonaRecord>, 'memoryMode' | 'toolMode' | 'selectedTools' | 'errorReply' | 'beginDialogs'> = {};
    if (body.memoryMode !== undefined) {
      if (body.memoryMode !== 'shared' && body.memoryMode !== 'persona') {
        return rejectRequest(res, 400, 'memoryMode 只允许 shared 或 persona。');
      }
      settings.memoryMode = body.memoryMode;
    }
    if (body.toolMode !== undefined) {
      if (body.toolMode !== 'all' && body.toolMode !== 'selected' && body.toolMode !== 'none') {
        return { ok: false, error: 'toolMode 只允许 all、selected 或 none。' };
      }
      settings.toolMode = body.toolMode;
    }
    if (body.selectedTools !== undefined) {
      if (!Array.isArray(body.selectedTools) || !body.selectedTools.every((tool: unknown) => typeof tool === 'string')) {
        return { ok: false, error: 'selectedTools 必须是字符串数组。' };
      }
      settings.selectedTools = [...new Set((body.selectedTools as string[]).map((tool) => tool.trim()).filter(Boolean))];
    }
    if (body.errorReply !== undefined) {
      if (typeof body.errorReply !== 'string') return { ok: false, error: 'errorReply 必须是字符串。' };
      settings.errorReply = body.errorReply.trim();
    }
    if (body.beginDialogs !== undefined) {
      if (!Array.isArray(body.beginDialogs)) return { ok: false, error: 'beginDialogs 必须是消息数组。' };
      settings.beginDialogs = [];
      for (const dialog of body.beginDialogs as unknown[]) {
        if (typeof dialog !== 'object' || dialog === null || !('role' in dialog) || !('content' in dialog)
          || (dialog.role !== 'user' && dialog.role !== 'assistant') || typeof dialog.content !== 'string' || !dialog.content.trim()) {
          return { ok: false, error: 'beginDialogs 仅允许 user/assistant 角色及非空字符串 content。' };
        }
        settings.beginDialogs.push({ role: dialog.role, content: dialog.content });
      }
    }
    try {
      const existing = id ? personaStore.get(id) : undefined;
      const expectedRaw = body.expectedRevision;
      const expectedRevision = expectedRaw === undefined || expectedRaw === '' ? undefined : Number(expectedRaw);
      if (expectedRevision !== undefined && (!Number.isInteger(expectedRevision) || expectedRevision < 0)) {
        return { ok: false, error: 'expectedRevision 必须是非负整数。' };
      }
      if (existing && expectedRevision !== undefined && existing.revision !== expectedRevision) {
        return { ok: false, error: `人格已被其他编辑更新（当前 revision=${existing.revision}），请刷新后重试。` };
      }
      const record = existing
        ? personaStore.update(existing.id, { name, body: text, ...settings }, { expectedRevision: expectedRevision ?? existing.revision })
        : personaStore.create({ id: id || `persona-${Date.now().toString(36)}`, name, body: text, ...settings });
      return { ok: true, persona: record };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : '保存人格失败，请稍后重试。' };
    }
  };
  route('POST', '/personas', savePersona);
  route('PUT', '/personas', (req, res) => {
    const id = req.body?.id;
    if (typeof id !== 'string' || !PERSONA_ID_RE.test(id)) {
      return rejectRequest(res, 400, '人格 ID 格式非法。');
    }
    if (!store()?.get(id)) return rejectRequest(res, 404, '人格不存在。');
    return savePersona(req, res);
  });

  route('POST', '/personas/:id/default', (req, res) => {
    const id = req.params?.id;
    if (typeof id !== 'string' || !PERSONA_ID_RE.test(id)) return rejectRequest(res, 400, '人格 ID 格式非法。');
    const personaStore = store();
    if (!personaStore) return rejectRequest(res, 503, '人格仓库未就绪。');
    if (!personaStore.get(id)) return rejectRequest(res, 404, '人格不存在。');
    const persona = personaStore.setDefault(id);
    return { ok: true, defaultPersonaId: persona.id, persona };
  });

  route('GET', '/personas/:id/memories', (req, res) => {
    const id = req.params?.id;
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
      return rejectRequest(res, 400, '人格自我记忆 ID 只允许字母、数字、_ 或 -（1–64 字）。');
    }
    const personaStore = store();
    if (!personaStore) return rejectRequest(res, 503, '人格仓库未就绪。');
    if (!personaStore.get(id)) return rejectRequest(res, 404, '人格不存在。');
    return { ok: true, memories: personaStore.listSelfMemories(id) };
  });

  route('POST', '/personas/:id/memories', (req, res) => {
    const id = req.params?.id;
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
      return rejectRequest(res, 400, '人格自我记忆 ID 只允许字母、数字、_ 或 -（1–64 字）。');
    }
    const personaStore = store();
    if (!personaStore) return rejectRequest(res, 503, '人格仓库未就绪。');
    if (!personaStore.get(id)) return rejectRequest(res, 404, '人格不存在。');
    const { content, subjectKey } = req.body ?? {};
    if (typeof content !== 'string' || !content.trim() || [...content.trim()].length > 500
      || /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(content)) {
      return rejectRequest(res, 400, 'content 必须是非空字符串，不超过 500 字且不含控制字符。');
    }
    if (subjectKey !== undefined && (typeof subjectKey !== 'string' || !subjectKey.trim()
      || [...subjectKey.trim()].length > 128 || /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(subjectKey))) {
      return rejectRequest(res, 400, 'subjectKey 必须是非空字符串，不超过 128 字且不含控制字符。');
    }
    try {
      const memory = personaStore.addSelfMemory(id, {
        content: content.trim(),
        ...(typeof subjectKey === 'string' ? { subjectKey: subjectKey.trim() } : {}),
      });
      return { ok: true, memory };
    } catch (error) {
      if (error instanceof TypeError || error instanceof RangeError) return rejectRequest(res, 400, error.message);
      throw error;
    }
  });

  route('DELETE', '/personas/:id/memories/:atomId', (req, res) => {
    const id = req.params?.id;
    const atomId = req.params?.atomId;
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)
      || typeof atomId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(atomId)) {
      return rejectRequest(res, 400, '人格或记忆 ID 格式非法。');
    }
    const personaStore = store();
    if (!personaStore) return rejectRequest(res, 503, '人格仓库未就绪。');
    if (!personaStore.get(id)) return rejectRequest(res, 404, '人格不存在。');
    if (!personaStore.deleteSelfMemory(id, atomId)) return rejectRequest(res, 404, '自我记忆不存在。');
    return { ok: true, id: atomId };
  });

  route('DELETE', '/personas/:id', (req, res) => {
    const reject = (status: number, result: Record<string, unknown>): unknown => {
      if (res?.writeHead) {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end?.(JSON.stringify(result));
        return;
      }
      return result;
    };
    const personaStore = store() as PersonaDeletionStore | undefined;
    if (!personaStore || typeof personaStore.delete !== 'function') {
      return reject(503, { ok: false, error: '人格仓库未就绪，无法确认会话绑定，已拒绝删除。' });
    }
    const id = String(req.params?.id ?? '').trim();
    if (!id) return reject(400, { ok: false, code: 'invalid_id', error: '缺少人格 ID。', affectedSessions: 0 });
    const queryForce = req.query?.force;
    const bodyForce = req.body?.force;
    if ((queryForce !== undefined && queryForce !== '1') || (bodyForce !== undefined && typeof bodyForce !== 'boolean')) {
      return reject(400, { ok: false, error: 'force 查询参数仅支持 1，正文 force 必须是布尔值。' });
    }
    const result = personaStore.delete(id, { force: queryForce === '1' || bodyForce === true });
    if (!result.ok) return reject(result.code === 'not_found' ? 404 : result.code === 'invalid_id' ? 400 : 409, result);
    snapshots = snapshots.filter((snapshot) => snapshot.personaId !== id);
    saveSnapshots();
    return { ...result, message: `已删除人格，解绑 ${result.affectedSessions} 个会话并删除 ${result.deletedEvolutions} 条演化记录。` };
  });

  route('POST', '/personas/bind', (req) => {
    const personaStore = store();
    if (!personaStore) return { ok: false, error: '人格仓库未就绪。' };
    const scopeKey = String(req.body?.scopeKey ?? '').trim();
    const personaId = String(req.body?.personaId ?? '').trim();
    if (!SAFE_SCOPE_KEY_RE.test(scopeKey)) {
      return { ok: false, error: 'scopeKey 格式非法，例如 qq:group:123。' };
    }
    if (!personaStore.get(personaId)) return { ok: false, error: `找不到人格 ${personaId}。` };
    try {
      personaStore.bindSession(scopeKey, personaId);
      return { ok: true, scopeKey, personaId };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : '绑定人格失败，请稍后重试。' };
    }
  });

  route('POST', '/personas/unbind', (req, res) => {
    const { scopeKey, personaId } = req.body ?? {};
    if (typeof scopeKey !== 'string' || (!SAFE_SCOPE_KEY_RE.test(scopeKey) && !LEGACY_PERSONA_SESSION_RE.test(scopeKey))) {
      return rejectRequest(res, 400, '会话键格式非法。');
    }
    if (typeof personaId !== 'string' || !PERSONA_ID_RE.test(personaId)) return rejectRequest(res, 400, '人格 ID 格式非法。');
    const personaStore = store();
    if (!personaStore) return rejectRequest(res, 503, '人格仓库未就绪。');
    if (!personaStore.unbindSession(scopeKey, personaId)) return rejectRequest(res, 404, '会话绑定不存在或已变更。');
    return { ok: true, scopeKey };
  });

  route('POST', '/proposals/:id/rollback', (req, res) => {
    const personaStore = store();
    if (!personaStore) return { ok: false, error: '人格仓库未就绪。' };
    const id = String(req.params?.id ?? '').trim();
    const snapshot = snapshots.find((item) => item.evolutionId === id);
    if (!snapshot) return { ok: false, error: '没有该提案的演化前快照，无法回滚。' };
    const persona = personaStore.get(snapshot.personaId);
    if (!persona) return { ok: false, error: `人格 ${snapshot.personaId} 不存在。` };
    const appliedRevision = snapshot.previousRevision + 1;
    if (persona.revision !== appliedRevision || persona.body !== snapshot.proposedBody) {
      return rejectRequest(res, 409, '提案应用后人格已变更，无法回滚该版本。请刷新后检查当前正文。');
    }
    try {
      const updated = personaStore.update(persona.id, { body: snapshot.previousBody }, { expectedRevision: appliedRevision });
      return { ok: true, persona: updated, rolledBackTo: snapshot.previousRevision, evolutionId: id };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : '回滚失败，请刷新后重试。' };
    }
  });

  const askLearn = (
    op: 'summary' | 'learn' | 'propose' | 'clear-samples' | 'delete-feature',
    payload: Record<string, unknown> = {},
    timeoutMs = 3_000,
  ): Promise<Record<string, unknown>> => new Promise((resolve) => {
    let settled = false;
    const finish = (value: Record<string, unknown>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish({
      ok: false,
      disabled: true,
      error: '人格学习插件未启用；请启用 ext-persona-learn 后重试。',
    }), Math.max(1_000, timeoutMs));
    timer.unref?.();
    ctx.emit('persona/learn-control', { op, ...payload, reply: (state) => finish(state) });
  });
  route('GET', '/learn/summary', (req) => askLearn('summary', {
    ...(typeof req.query?.scopeKey === 'string' ? { scopeKey: req.query.scopeKey } : {}),
  }));
  // 一轮学习要串行跑 3 次 LLM（最长 45s）；给足 60s，避免把“仍在学习”误报成插件未启用。
  route('POST', '/learn', (req) => askLearn('learn', { scopeKey: String(req.body?.scopeKey ?? '') }, 60_000));
  route('POST', '/learn/propose', (req) => askLearn('propose', {
    featureId: String(req.body?.featureId ?? ''),
    ...(typeof req.body?.personaId === 'string' ? { personaId: req.body.personaId } : {}),
  }));
  route('POST', '/learn/samples/clear', (req) => askLearn('clear-samples', {
    ...(typeof req.body?.scopeKey === 'string' ? { scopeKey: req.body.scopeKey } : {}),
  }));
  route('DELETE', '/learn/features/:id', (req) => askLearn('delete-feature', {
    featureId: String(req.params?.id ?? ''),
  }));

}
