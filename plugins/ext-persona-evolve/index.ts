import { definePlugin } from '#kenshio/sdk';
import fs from 'node:fs';
import path from 'node:path';
import {
  registerPersonaSnapshotCleanup,
  scopeKeyOf,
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

const LEARNED = '[表达学习:';
const expired = '学习依据已失效或无法复核，未应用。请在原群重新学习。';
// Old learning proposals stored exactly one of the built-in goals and no
// provenance. Never silently reclassify those pending records as manual edits.
const legacyGoal = /^(?:减少模板感和机器腔，更像自然的群聊发言|更关注对方情绪，先回应感受再给内容|缩短回复，先给结论再补细节|学习轻松幽默的节奏，但不复制具体梗|结构清楚、措辞准确，不确定的内容明确说明|更善于追问细节、承接话题|贴近群聊整体氛围，不强化单一方向)/u;

function verifyFeature(ctx: Context, persona: PersonaRecord, featureId: string) {
  if (!/^feature-[a-f0-9]{64}$/.test(featureId)) return;
  const replies: Record<string, unknown>[] = [];
  // Synchronous only: no await between checking sources and committing the
  // optimistic revision. No provider, ambiguous ownership or error => deny.
  ctx.emit('persona/learn-control', { op: 'verify', featureId, personaId: persona.id, reply: state => replies.push(state) });
  const state = replies[0];
  if (replies.length !== 1 || state?.ok !== true || state.revision !== persona.revision || typeof state.block !== 'string'
    || typeof state.summary !== 'string' || typeof state.scopeKey !== 'string') return;
  return { block: state.block, scopeKey: state.scopeKey, goal: `${LEARNED}${featureId}] ${state.summary}` };
}

function checkProposal(ctx: Context, store: PersonaStore, proposal: PersonaEvolutionRecord, event?: UnifiedMessageEvent): string | undefined {
  const reason = proposal.rationale ?? '';
  if (!reason.startsWith(LEARNED) && !legacyGoal.test(reason)) return;
  try {
    const persona = store.get(proposal.personaId);
    const featureId = reason.slice(LEARNED.length).split(']')[0]!;
    const verified = persona && verifyFeature(ctx, persona, featureId);
    if (persona && verified && verified.goal === reason && persona.revision === proposal.baseRevision
      && writeBlock(persona.body, verified.block) === proposal.proposedBody) {
      if (event && (scopeKeyOf(event) !== verified.scopeKey || !ctx.get('auth')?.isAdmin(event))) return '请由原群 Bot 管理员审批。';
      return;
    }
    store.decideEvolution(proposal.id, 'cancelled', expired);
  } catch { /* Unavailable evidence or a concurrent decision never permits an apply. */ }
  return expired;
}

interface EvolutionSnapshot {
  evolutionId: string;
  personaId: string;
  previousBody: string;
  previousRevision: number;
  proposedBody: string;
  decidedBy: string;
  decidedAt: number;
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

export const { name, inject, apply, packageId } = definePlugin('ext-persona-evolve', ['pipeline', 'cognitive'], setup);

export const schema: PluginConfigSchema = {
  title: '人格调整与审核',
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
  writable?: () => boolean,
  signal?: AbortSignal,
): Promise<string> {
  const evolution = store.listEvolutions().find((item) => item.id === evolutionId);
  if (!evolution) return `revision ${evolutionId || ''} 不存在。`;
  if (evolution.status !== 'pending') return `revision ${evolution.id} 已处理（${evolution.status}）。`;

  if (decision === 'reject') {
    store.decideEvolution(evolution.id, 'rejected');
    return `已驳回 ${evolution.id}。`;
  }
  if (decision !== 'approve') return '请明确选择 approve 或 reject。';
  const refusal = checkProposal(ctx, store, evolution, event);
  if (refusal) return refusal;

  const approval = ctx.get('approval');
  if (!approval) return '没有审批通道，已拒绝（fail-closed），请在控制台启用审批。';

  const outcome = await approval.request({
    action: 'persona-apply',
    summary: `应用人格变更 ${evolution.id}（IRIS_EVOLUTION）`,
    sessionId: event?.sessionId ?? 'system',
    details: evolution.rationale?.startsWith(LEARNED)
      ? { baseRevision: evolution.baseRevision, rationale: evolution.rationale, suggestion: proposalView(store, evolution).blockContent }
      : `baseRevision=${evolution.baseRevision}`,
  }, signal);

  if (signal?.aborted || (writable && !writable())) return '人格演化已停用或审批已取消，未应用提案。';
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
    const stale = checkProposal(ctx, store, evolution, event);
    if (stale) return stale;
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

function setup(ctx: Context, config: Record<string, unknown> = {}): void {
  if (config.enabled === false) return;
  void ctx.inject(['sessionAccess', 'longTermMemory'], child => {
    if (child.longTermMemory.mode === 'full' && child.longTermMemory.writer) installEvolution(child, config);
  });
}

function installEvolution(ctx: Context, config: Record<string, unknown>): void {
  const provider = ctx.longTermMemory;
  let active = true;
  ctx.effect(() => () => { active = false; });
  const writable = () => active && ctx.get('longTermMemory') === provider && provider.mode === 'full' && Boolean(provider.writer);
  const log = pluginLogger(ctx, name);
  const maxBlockChars = Math.max(100, Math.min(4000, Number(config.maxBlockChars) || 1200));
  const store = () => writable() ? cognitivePersonaStore(ctx) : undefined;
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
          : parts[1];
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
          writable,
          call.signal,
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
    const persona = typeof request.input.personaId === 'string' && personaStore.get(request.input.personaId);
    if (!persona || typeof request.input.featureId !== 'string') { request.reply(expired); return; }
    const verified = verifyFeature(ctx, persona, request.input.featureId);
    if (!verified || verified.block !== request.input.block) { request.reply(expired); return; }
    const result = proposalRecord(personaStore, {
      personaId: persona.id,
      block: verified.block,
      goal: verified.goal,
      maxBlockChars,
    });
    request.reply(result.ok ? `候选已登记：${result.record.id}（等待审批）` : `提交失败：${result.error}`);
  });

  registerPersonaSnapshotCleanup(ctx, (id) => {
    snapshots = snapshots.filter((snapshot) => snapshot.personaId !== id);
    saveSnapshots();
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
        if (!writable()) return rejectRequest(res, 403, '人格演化已停用。');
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
      if (decision === 'approve') {
        const refusal = checkProposal(ctx, personaStore, evolution);
        if (refusal) return { ok: false, error: refusal };
      }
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

  route('POST', '/proposals/:id/rollback', (req, res) => {
    const personaStore = store();
    if (!personaStore) return { ok: false, error: '人格仓库未就绪。' };
    const id = String(req.params?.id ?? '').trim();
    const snapshot = snapshots.find((item) => item.evolutionId === id);
    if (!snapshot || !personaStore.listEvolutions(snapshot.personaId, 'approved').some(record => record.id === id)) return { ok: false, error: '没有该提案的演化前快照，无法回滚。' };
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
