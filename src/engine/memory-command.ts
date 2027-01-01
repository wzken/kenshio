import crypto from 'node:crypto';
import { pluginLogger } from '../plugin-kit.ts';
import type {
  Context,
  LedgerScopeOverview,
  PersonaContext,
  PrivacyViewer,
  RecallHit,
  RecallPath,
  ScopeKey,
  UnifiedMessageEvent,
} from '../contracts.ts';
import { segmentForFts } from '../ledger/indexes.ts';
import { isMemoryRestricted } from '../ledger/memory-consent.ts';
import { scopeKeyOf, viewerOf, visibilityOfChat } from './scope.ts';
import { createPersonaResolver, personaContextOf } from './persona-resolve.ts';

/**
 * Ledger 插件拥有的 `/记忆` 斜杠指令（0-token 控制面）。
 *
 * - 与 `/人格` 一样注册为 slash tool，由 `pipeline.handleControl` 在 SafetyGate 之后直通；
 * - 不写 `atoms`（斜杠在 `ingestAndEnrich` 之前被消费）；
 * - 所有查询/更替都经过 PrivacyWall 与当前 `scopeKey`，绝不能跨群；
 * - 蒸馏只认 `ctx.auth.isAdmin`（`data/admins.json` 唯一信源）。
 */

const PATH_LABELS: Record<RecallPath, string> = {
  time: '时间区间',
  fts: '全文',
  hot: '热向量',
  cold: '冷向量',
  graph: '图谱',
  alias: '别名',
};

interface CommandInvocation {
  ctx: Context;
  event: UnifiedMessageEvent;
  signal: AbortSignal;
  scopeKey: ScopeKey;
  viewer: PrivacyViewer;
  personaContext: PersonaContext;
  rest: string;
}

interface CommandContribution {
  aliases: readonly string[];
  usage: string;
  execute(invocation: CommandInvocation): Promise<string>;
}

const contributions = new WeakMap<Context, Set<CommandContribution>>();

function commandContributions(ctx: Context): Set<CommandContribution> {
  let entries = contributions.get(ctx.root);
  if (!entries) {
    entries = new Set();
    contributions.set(ctx.root, entries);
  }
  return entries;
}

function registerContribution(ctx: Context, contribution: CommandContribution): void {
  ctx.effect(() => {
    const entries = commandContributions(ctx);
    if ([...entries].some((entry) => entry.aliases.some((alias) => contribution.aliases.includes(alias)))) {
      throw new Error(`Duplicate memory subcommand: ${contribution.aliases[0]}`);
    }
    entries.add(contribution);
    return () => { entries.delete(contribution); };
  });
}

function usage(ctx: Context): string {
  return [
    '用法：',
    '/记忆 — 当前作用域记忆概览',
    ...(ctx.get('cognitive')?.longTermMode === 'readonly' ? [] : [
      '/记忆 记 <内容> — 手工写入一条 claim',
      '/记忆 忘 <atomId|关键词> — 归档为 SUPERSEDES（可回滚）',
    ]),
    ...[...commandContributions(ctx)].map((entry) => entry.usage),
  ].join('\n');
}

interface BackfillLike {
  kick(seq?: number): void;
  readonly running: boolean;
}

interface DistillerLike {
  distill(scopeKey: ScopeKey, personaContext: PersonaContext): Promise<{
    ok: boolean;
    skipped?: string;
    error?: string;
    retryAt?: number;
    processed: number;
    claims: number;
    relations: number;
    supersedes: number;
    coreBlocks: number;
    tokensUsed: number;
  }>;
}

function truncate(value: string, max = 160): string {
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function formatPaths(paths: readonly RecallPath[]): string {
  return paths.map((path) => PATH_LABELS[path] ?? path).join('/') || '未知';
}

function formatOverview(overview: LedgerScopeOverview): string {
  const coverage = overview.vectorEligibleAtoms > 0
    ? `${overview.vectorizedAtoms}/${overview.vectorEligibleAtoms}（${(overview.vectorCoverage * 100).toFixed(1)}%）`
    : '0/0（暂无活跃文本）';
  return [
    `📚 记忆概览（${overview.scopeKey}）`,
    `活跃事实：${overview.activeClaims} · 总原子：${overview.totalAtoms}`,
    `向量回填：${coverage}`,
    `核心块：${overview.coreBlocks} · 当前人格：${overview.persona ? `${overview.persona.name}（${overview.persona.id}）` : '未配置'}`,
  ].join('\n');
}

function parseSubcommand(raw: string): { command: string; rest: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { command: '', rest: '' };
  const match = trimmed.match(/^(\S+)\s*([\s\S]*)$/);
  return { command: match?.[1] ?? '', rest: (match?.[2] ?? '').trim() };
}

function hitLine(hit: RecallHit, index: number): string {
  return `${index + 1}. [${hit.score.toFixed(4)}] ${truncate(hit.content)}（${formatPaths(hit.paths)}）`;
}

export function registerMemoryCommand(ctx: Context, mode = ctx.get('cognitive')?.longTermMode): void {
  if (typeof ctx.pipeline?.registerTool !== 'function') return;
  const log = pluginLogger(ctx, 'memory-command');

  ctx.pipeline.registerTool({
    name: 'kernel_memory',
    slashCommand: '记忆',
    scope: 'all',
    description: mode === 'readonly' ? '查看和检索记忆（只读）' : '查看/检索/记录/忘记记忆，或手动触发蒸馏',
    parameters: {
      type: 'object',
      properties: { input: { type: 'string', description: '子命令与参数' } },
    },
    async execute(input, call) {
      call.signal.throwIfAborted();
      const event = call.event;
      const cognitive = ctx.get('cognitive');
      if (!event || !cognitive || !['full', 'readonly'].includes(cognitive.longTermMode)) return '记忆账本尚未就绪。';
      const scopeKey = scopeKeyOf(event);
      const viewer = viewerOf(event);
      const personaId = createPersonaResolver({ personas: cognitive.personas }).resolve({ scopeKey });
      const persona = cognitive.personas.get(personaId);
      if (!persona) return '当前人格尚未就绪。';
      const personaContext = personaContextOf(persona);
      const memoryPersonaId = personaContext.memoryMode === 'persona' ? personaContext.personaId : undefined;
      const raw = typeof input._raw === 'string'
        ? input._raw
        : typeof input.input === 'string'
          ? input.input
          : '';
      const { command, rest } = parseSubcommand(raw);
      const backfill = ctx.get('embeddingBackfill') as BackfillLike | undefined;

      if (!command) return formatOverview(cognitive.scopeOverview(scopeKey, personaContext));
      if (viewer.chatType === 'private' && rest) {
        const db = ctx.get('storage')?.db;
        if (!db) return '无法核对私聊记忆权限，请稍后重试。';
        if (isMemoryRestricted(db, scopeKey, rest)) return '这个话题已限制记忆使用。可在私聊中查看我的记忆限制。';
      }

      const contribution = [...commandContributions(ctx)].find((entry) => entry.aliases.includes(command));
      if (contribution) {
        return contribution.execute({ ctx, event, signal: call.signal, scopeKey, viewer, personaContext, rest });
      }

      if (cognitive.longTermMode === 'readonly') return `长期记忆为只读模式。\n${usage(ctx)}`;
      if (command === '记' || command === '记住' || command === 'save') {
        if (!rest) return '请提供要记住的内容。';
        if (rest.length > 2000) return '内容过长（最多 2000 字），请压缩后再记。';
        try {
          const subjectKey = `manual:${crypto.createHash('sha1').update(`${scopeKey}\0${rest}`).digest('hex').slice(0, 16)}`;
          const atom = cognitive.appendClaim({
            scopeKey,
            visibility: visibilityOfChat(event.chatType),
            personaId: memoryPersonaId,
            content: rest,
            subjectKey,
            anchors: segmentForFts(rest).split(/\s+/).filter(Boolean),
            meta: { manual: true, source: '/记忆' },
          });
          backfill?.kick(atom.seq);
          return `已记住 [${atom.id}]（${scopeKey}）。`;
        } catch (error) {
          log.warn('手工写入记忆失败', error);
          return '记忆写入失败，请稍后重试。';
        }
      }

      if (command === '忘' || command === '忘记' || command === 'forget') {
        if (!rest) return '请提供要忘记的 atomId 或关键词。';
        const candidates = await findForgetCandidates({
          ctx,
          scopeKey,
          viewer,
          personaContext,
          query: rest,
          signal: call.signal,
        });
        if (candidates.length === 0) return `没有找到当前作用域内可忘记的事实：「${truncate(rest, 40)}」。`;
        if (candidates.length > 1) {
          return [
            `「${truncate(rest, 40)}」匹配到 ${candidates.length} 条事实，请用 atomId 精确指定：`,
            ...candidates.slice(0, 5).map((atom, index) => `${index + 1}. ${atom.id} · ${truncate(atom.content)}`),
          ].join('\n');
        }
        call.signal.throwIfAborted();
        ctx.fiber.assertActive();
        const target = candidates[0]!;
        try {
          const result = cognitive.forgetClaim({
            atomId: target.id,
            scopeKey,
            personaId: memoryPersonaId,
            reason: `chat /记忆 忘 by ${event.senderId}`,
          });
          const edge = result.edges.find((item) => item.relation === 'SUPERSEDES');
          return edge
            ? `已忘记 [${target.id}]，linkId=${edge.seq}（可用 Studio 回滚）。`
            : `已归档 [${target.id}]，但未生成可回滚的 SUPERSEDES 边。`;
        } catch (error) {
          log.warn('忘记记忆失败', error);
          return '忘记失败：目标不存在、已失效或不在当前作用域。';
        }
      }

      return usage(ctx);
    },
  });
}

async function findForgetCandidates(params: {
  ctx: Context;
  scopeKey: ScopeKey;
  viewer: PrivacyViewer;
  personaContext: PersonaContext;
  query: string;
  signal: AbortSignal;
}): Promise<Array<{ id: string; content: string; seq: number }>> {
  const { ctx, scopeKey, viewer, personaContext, query, signal } = params;
  const cognitive = ctx.get('cognitive');
  if (!cognitive) return [];

  // 精确 atomId 优先：避免关键词误伤多条事实。
  const direct = cognitive.getAtom(query);
  if (direct && direct.kind === 'claim' && direct.scopeKey === scopeKey && direct.isActive && cognitive.privacy.canRead(viewer, direct, { personaContext })) {
    return [{ id: direct.id, content: direct.content, seq: direct.seq }];
  }

  const recall = ctx.get('recall');
  if (!recall) return [];
  const embedding = await recall.queryEmbedding?.(query, signal);
  signal.throwIfAborted();
  const result = recall.recall({
    scopeKey,
    viewer,
    personaContext,
    text: query,
    limit: 12,
    ...(embedding ? { embedding } : {}),
  });
  const seen = new Set<string>();
  const candidates: Array<{ id: string; content: string; seq: number }> = [];
  for (const hit of result.hits) {
    if (seen.has(hit.atomId)) continue;
    seen.add(hit.atomId);
    const atom = cognitive.getAtom(hit.atomId);
    if (!atom || atom.kind !== 'claim' || !atom.isActive) continue;
    if (atom.scopeKey !== scopeKey || !cognitive.privacy.canRead(viewer, atom, { personaContext })) continue;
    candidates.push({ id: atom.id, content: atom.content, seq: atom.seq });
  }
  return candidates;
}

/** Recall 插件拥有查询子命令；注册随调用方 fiber 撤销。 */
export function registerMemoryRecallCommand(ctx: Context): void {
  registerContribution(ctx, {
    aliases: ['查', '查询', 'search'],
    usage: '/记忆 查 <关键词> — 多路召回 Top 5',
    execute: executeRecall,
  });
}

async function executeRecall({ ctx, signal, scopeKey, viewer, personaContext, rest }: CommandInvocation): Promise<string> {
  if (!rest) return '请提供要检索的关键词。';
  const recall = ctx.get('recall');
  if (!recall) return '召回服务尚未就绪。';
  const embedding = await recall.queryEmbedding?.(rest, signal);
  signal.throwIfAborted();
  try {
    const result = recall.recall({
      scopeKey,
      viewer,
      personaContext,
      text: rest,
      limit: 5,
      ...(embedding ? { embedding } : {}),
    });
    if (result.hits.length === 0) return `记忆中没有找到与「${rest}」相关的内容。`;
    return [`🔎 记忆检索「${truncate(rest, 40)}」（${scopeKey}）`, ...result.hits.map(hitLine)].join('\n');
  } catch (error) {
    if (signal.aborted) throw error;
    pluginLogger(ctx, 'memory-command').warn('记忆检索失败', error);
    return '记忆检索失败，请稍后重试。';
  }
}

/** Distill 插件拥有蒸馏子命令；权限每次调用时复核。 */
export function registerMemoryDistillCommand(ctx: Context): void {
  registerContribution(ctx, {
    aliases: ['蒸馏', 'distill'],
    usage: '/记忆 蒸馏 — 手动触发蒸馏（仅 Bot 管理员）',
    execute: executeDistill,
  });
}

async function executeDistill({ ctx, signal, event, scopeKey, personaContext }: CommandInvocation): Promise<string> {
  const backfill = ctx.get('embeddingBackfill') as BackfillLike | undefined;
  const auth = ctx.get('auth');
  if (!auth?.isAdmin(event)) return '拒绝执行：/记忆 蒸馏 仅限 Bot 管理员。';
  const distiller = ctx.get('distiller') as DistillerLike | undefined;
  if (!distiller) return '蒸馏服务未就绪：请先配置可用的记忆蒸馏模型。';
  try {
    const result = await distiller.distill(scopeKey, personaContext);
    signal.throwIfAborted();
    if (!result.ok) {
      if (result.skipped === 'empty') return `蒸馏完成：${scopeKey} 没有待处理的新消息。`;
      if (result.skipped === 'budget') return '蒸馏预算已用尽（UTC 日预算），请明日再试或调高预算。';
      if (result.skipped === 'backoff') {
        return `蒸馏处于退避窗口${result.retryAt ? `，预计 ${new Date(result.retryAt).toLocaleString('zh-CN', { hour12: false })} 后重试` : ''}。`;
      }
      return `蒸馏失败：${truncate(result.error ?? '未知错误')}`;
    }
    if (result.claims + result.supersedes > 0) backfill?.kick();
    return [
      `🧪 蒸馏完成（${scopeKey}）`,
      `处理 ${result.processed} 条 · 新增 ${result.claims} · 更替 ${result.supersedes} · 关系 ${result.relations}`,
      `用量：${result.tokensUsed} token`,
    ].join('\n');
  } catch (error) {
    if (signal.aborted) throw error;
    pluginLogger(ctx, 'memory-command').warn('手动蒸馏失败', error);
    return '蒸馏失败，请稍后重试。';
  }
}
