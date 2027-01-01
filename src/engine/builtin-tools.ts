import { randomUUID } from 'node:crypto';
import type {
  ApprovalOutcome,
  BuiltinToolOptions,
  BuiltinToolRegistry,
  BuiltinToolResult,
  MediaAsset,
  MediaVault,
  ReplyContent,
  RecallResult,
  ToolCallContext,
  ToolSpec,
  UnifiedMessageEvent,
  Visibility,
} from '../contracts.ts';
import { PERSONA_SELF_SCOPE_RE } from '../contracts.ts';
import { readMemoryEvidence } from '../ledger/evidence.ts';
import { memoryConsentSnapshot } from '../ledger/memory-consent.ts';
import { indexAtomFts } from '../ledger/indexes.ts';
import { SAFE_SCOPE_KEY_RE } from '../ledger/privacy.ts';
import { writeUntrustedClaim } from '../ledger/review-resolution.ts';
import { turnInputIds, turnPersonaContexts } from './persona-resolve.ts';
import { scopeKeyOf, viewerOf as viewerOfEvent } from './scope.ts';

/** Tool provenance is set by the reason loop for the event that received the output. */
export const externalMemoryContext = new WeakSet<UnifiedMessageEvent>();

/** 常驻工具（按 name 排序后进入 Segment 1 稳态前缀）。 */
export const BUILTIN_TOOL_NAMES = [
  'memory_evidence',
  'memory_recall',
  'memory_save',
  'memory_supersede',
  'read_inbound_file',
  'send_meme',
] as const;

type Args = Record<string, unknown>;

function str(args: Args, key: string): string | undefined {
  const value = args[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function viewerOf(event: UnifiedMessageEvent) {
  // 统一由 scope.ts 派生：sessionId（`group:<gid>`）绝不能当 scopeKey 用。
  return viewerOfEvent(event);
}

function visibilityOf(event: UnifiedMessageEvent): Visibility {
  return event.chatType === 'group' ? 'group_shared' : 'private';
}

function truncate(
  content: string | ReplyContent,
  maxChars: number,
): { content: string | ReplyContent; truncated: boolean } {
  if (typeof content !== 'string') return { content, truncated: false };
  if (content.length <= maxChars) return { content, truncated: false };
  return { content: content.slice(0, maxChars), truncated: true };
}

function formatExplicitRecall(
  recalled: RecallResult,
  self: readonly { id: string; content: string }[],
  maxChars: number,
): { content: string; truncated: boolean; atomIds: readonly string[] } {
  const atomIds = new Set<string>();
  let content = recalled.hits.length ? '' : recalled.text.slice(0, maxChars);
  let truncated = !recalled.hits.length && recalled.text.length > content.length;
  for (const hit of recalled.hits) {
    const header = `${content ? '\n' : ''}[atomId=${hit.atomId}] `;
    const available = maxChars - content.length - header.length;
    const body = `${hit.content}${hit.enrichedText ? `\n  ${hit.enrichedText}` : ''}`;
    const visible = body.slice(0, Math.max(0, available));
    if (visible.trim()) {
      content += header + visible;
      atomIds.add(hit.atomId);
    }
    if (visible.length < body.length) {
      truncated = true;
      break;
    }
  }
  if (self.length) {
    const header = `${content ? '\n\n' : ''}### 角色自我记忆\n`;
    const entries: string[] = [];
    let remaining = maxChars - content.length - header.length - 2;
    for (const { id, content: memory } of self) {
      const encoded = JSON.stringify({ id, content: memory });
      const length = encoded.length + (entries.length ? 1 : 0);
      if (length > remaining) {
        truncated = true;
        break;
      }
      entries.push(encoded);
      remaining -= length;
      if (memory.trim()) atomIds.add(id);
    }
    if (entries.length) content += `${header}[${entries.join(',')}]`;
  }
  return { content, truncated, atomIds: [...atomIds] };
}

/**
 * 常驻工具的 description 直接进 Segment 1 稳态前缀：模型靠它判断"什么时候该用"，
 * 所以必须写清触发场景与参数含义，不能是「内核常驻工具 xxx」这种无信息模板。
 * 参数 schema 属于对外契约（下游有测试与 schema 校验），这里只改描述。
 */
const DESCRIPTIONS: Record<string, string> = {
  memory_evidence:
    '核对一条召回事实的原始对话证据。atomId 使用 memory_recall 返回的原子 ID。' +
    '仅返回当前可见的有效事实及其直接来源原文，来源不存在时可能为空。',
  memory_recall:
    '检索长期记忆：跨会话保存的用户事实、偏好、称呼、长期目标与过往约定，也可以查群里的重要信息。' +
    '当用户问「你还记得……」、需要用到当前上下文之外的信息，或要核对过去说过的事实/偏好时调用。' +
    'query 用自然语言写清关键实体与主题（例：「小明的猫叫什么」「上次约定的截止时间」），不要只给一个泛词；' +
    'limit 是返回条数，默认 8，命中太多时先收窄 query，命中太少再适当调大。',
  memory_save:
    '把值得长期记住的稳定事实或偏好写进记忆（例：称呼、口味、作息、长期目标、双方约定）。' +
    'subjectKey 是这条事实的主题键（例：「称呼」「喜欢的饮料」「时区」）：同一 subjectKey 后续可以用 memory_supersede 更新；' +
    '省略 subjectKey 时按普通对话原文保存。只存稳定信息，不要存一次性闲聊、抱怨或临时状态。' +
    'target 默认 conversation。persona_self 只记角色自身的经历、成长、偏好和设定，内容会跨会话使用。' +
    '禁止写入任何用户姓名、QQ 号、身份标识、私聊秘密或其他用户隐私。私聊中请使用 conversation。',
  memory_supersede:
    '当旧事实被新事实取代时使用：写入新事实并让旧事实失效（例：用户换了工作、常去的店搬了、改了称呼）。' +
    '必须同时给出 subjectKey（与旧事实相同的主题键）和 targetAtomId（被取代原子的 id，可先用 memory_recall 查到）；' +
    '只在确认旧信息已经过期时使用，不要用它做普通保存。该工具管理员限定，执行会触发审批。',
  send_meme:
    '发送一张表情包图片，用来表达情绪或活跃气氛。必填 mood：1–3 个情绪/场景关键词（例：「开心」「无语」「猫」「晚安」）；' +
    '可选 query：画面或梗的描述（例：「猫猫竖大拇指」「捂脸笑」），用于提高语义匹配度。' +
    '不要每句话都发：只在情绪或气氛合适时偶尔使用，一轮对话最多一张、两次之间至少间隔一分钟；' +
    '没搜到贴题的表情包时工具会返回失败，此时直接用纯文字回复，不要反复重试。',
  read_inbound_file:
    '读取用户随消息上传的通用文件（role=file）。assetId 来自入站文本里的 [文件 #assetId 名称 (大小)] 标签；' +
    '只支持文本类文件（txt/md/json/csv/log/yaml/xml/html/代码等），二进制文件会返回保存信息而不是乱码。' +
    '该工具强制经过隐私墙：只能读取当前会话可见的文件，跨群/私聊文件一律拒绝。',
};

const PARAMS: Record<string, ToolSpec['parameters']> = {
  memory_evidence: {
    type: 'object',
    properties: { atomId: { type: 'string', description: '召回结果中的原子 ID' } },
    required: ['atomId'],
  },
  memory_recall: {
    type: 'object',
    properties: {
      query: { type: 'string', description: '检索文本' },
      limit: { type: 'number', description: '返回条数' },
    },
    required: ['query'],
  },
  memory_save: {
    type: 'object',
    properties: {
      content: { type: 'string' },
      subjectKey: { type: 'string' },
      target: { type: 'string', enum: ['conversation', 'persona_self'] },
    },
    required: ['content'],
  },
  memory_supersede: {
    type: 'object',
    properties: {
      content: { type: 'string' },
      subjectKey: { type: 'string' },
      targetAtomId: { type: 'string' },
    },
    required: ['content', 'subjectKey'],
  },
  send_meme: {
    type: 'object',
    properties: {
      mood: {
        type: 'string',
        description: '1–3 个情绪/场景关键词，如「开心」「无语」「猫」「晚安」',
      },
      query: {
        type: 'string',
        description: '可选的画面或梗描述，用于提高语义匹配度',
      },
    },
    required: ['mood'],
  },
  read_inbound_file: {
    type: 'object',
    properties: {
      assetId: { type: 'string', description: '入站文件标签里的 assetId（sha256）' },
      maxChars: { type: 'number', description: '最多返回字符数，默认 8000' },
    },
    required: ['assetId'],
  },
};

function specOf(name: typeof BUILTIN_TOOL_NAMES[number]): ToolSpec {
  return {
    name,
    description: DESCRIPTIONS[name] ?? name,
    parameters: PARAMS[name]!,
    resident: true,
    scope: 'all',
    ...(name === 'memory_supersede' ? { adminOnly: true } : {}),
    // 直接持有 ToolSpec 的调用方无法绕过 registry 的权限/审批链。
    async execute(): Promise<string> {
      return '请通过 BuiltinToolRegistry 执行内核工具';
    },
  };
}

interface InboundFileReader {
  readInboundFile(input: {
    assetId: string;
    viewer: ReturnType<typeof viewerOf>;
    currentInputs?: readonly string[];
  }): Promise<{ asset: MediaAsset; data: Uint8Array } | undefined>;
}

function inboundFileReader(media: MediaVault | undefined): InboundFileReader | undefined {
  if (!media) return undefined;
  const candidate = media as unknown as Partial<InboundFileReader>;
  return typeof candidate.readInboundFile === 'function'
    ? candidate as InboundFileReader
    : undefined;
}

const TEXT_FILE_EXTS = new Set([
  'txt', 'md', 'markdown', 'json', 'jsonl', 'csv', 'tsv', 'log', 'yaml', 'yml',
  'xml', 'html', 'htm', 'css', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py',
  'sh', 'sql', 'toml', 'ini', 'cfg', 'conf', 'env',
]);

function isTextFile(asset: MediaAsset): boolean {
  if (asset.mime.startsWith('text/')) return true;
  if (asset.mime === 'application/json' || asset.mime === 'application/xml') return true;
  return TEXT_FILE_EXTS.has(asset.ext.toLowerCase());
}

function fileDisplayName(asset: MediaAsset): string {
  return asset.caption?.trim() || `${asset.sha256.slice(0, 8)}.${asset.ext}`;
}

/** 两次发表情包之间的最小间隔：避免模型每轮都甩图刷屏（默认 60s，可由 options 覆盖）。 */
const MEME_COOLDOWN_MS = 60_000;
/** 每个作用域记住最近发过的几张，发送时优先换新的。 */
const MEME_HISTORY_LIMIT = 3;
/** 模块级：同一进程内多个 registry 实例共享冷却与去重历史。 */
const memeCooldown = new Map<string, number>();
const memeHistory = new Map<string, string[]>();
/** One candidate per turn. The permission is never serialized into tool output or a prompt. */
const turnMemes = new WeakMap<UnifiedMessageEvent, { vault: MediaVault; image: string; permitted: () => boolean }>();

/** Only project the kind, never the path or the mood text supplied to the tool. */
export function isTurnMeme(event: UnifiedMessageEvent, images: readonly string[]) {
  const selected = turnMemes.get(event);
  return !!selected && images.includes(selected.image);
}

/** Recheck the original venue, not any readable asset with the same content hash.
 * The second check runs immediately before committing, after asynchronous reply hooks. */
export function turnMemePermitted(event: UnifiedMessageEvent, media?: MediaVault): boolean {
  const pick = turnMemes.get(event);
  if (!pick) return true;
  try { return media === pick.vault && pick.permitted(); }
  catch { return false; }
}

export function recheckTurnImages(event: UnifiedMessageEvent, images: readonly string[]): string[] {
  const pick = turnMemes.get(event);
  if (!pick) return [...images];
  // A different tool may already own the only image slot. Don't block it if
  // an unused meme selection has since been revoked or filtered out.
  if (!images.includes(pick.image)) {
    turnMemes.delete(event);
    return [...images];
  }
  return turnMemePermitted(event, pick.vault) ? [...images] : images.filter(image => image !== pick.image);
}

/**
 * 加权随机挑选：列表按顺序编号 0..n-1，权重 `1/(rank+1)`，越靠前越可能被选中。
 * 纯函数，`random` 可注入以便测试确定性。
 */
export function pickWeighted<T>(list: readonly T[], random: () => number = Math.random): T | undefined {
  if (list.length === 0) return undefined;
  const weights = list.map((_, index) => 1 / (index + 1));
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  let cursor = random() * total;
  for (let index = 0; index < list.length; index++) {
    cursor -= weights[index]!;
    if (cursor < 0) return list[index]!;
  }
  return list[list.length - 1];
}

export type BuiltinToolName = typeof BUILTIN_TOOL_NAMES[number];

export interface BuiltinToolRegistryOptions extends BuiltinToolOptions {
  toolNames?: readonly BuiltinToolName[];
  onMemoryAccess?: (atomIds: readonly string[]) => void;
}

export function createBuiltinToolRegistry(options: BuiltinToolRegistryOptions): BuiltinToolRegistry {
  const maxChars = options.maxResultChars ?? 4000;
  const memeCooldownMs = Math.max(0, Math.floor(options.memeCooldownMs ?? MEME_COOLDOWN_MS));
  const tools = (options.toolNames ?? BUILTIN_TOOL_NAMES).map(specOf);

  async function askApproval(
    name: string,
    args: Args,
    event: UnifiedMessageEvent,
    signal: AbortSignal,
    summary: string,
  ): Promise<boolean> {
    if (!options.approval) return false;
    const outcome: ApprovalOutcome = await options.approval.request(
      {
        action: `tool:${name}`,
        summary,
        details: args,
        sessionId: event.sessionId,
        requesterId: event.senderId,
      },
      signal,
    );
    return outcome === 'allowed-once';
  }

  return {
    tools,
    get(name: string): ToolSpec | undefined {
      return tools.find((tool) => tool.name === name);
    },

    async execute(name: string, args: Args, call: ToolCallContext, resultCharBudget = maxChars): Promise<BuiltinToolResult> {
      call.signal.throwIfAborted();
      const spec = tools.find((tool) => tool.name === name);
      if (!spec) return { ok: false, reason: '未知工具' };
      const event = call.event;
      if (!event) return { ok: false, reason: '缺少消息上下文' };

      // 1) adminOnly / scope / PrivacyWall 必须先于 pre-execute，且不可被插件抢占。
      if (spec.adminOnly === true && options.auth?.isAdmin(event) !== true) {
        return { ok: false, reason: '需要管理员权限' };
      }
      if (spec.scope === 'group' && event.chatType !== 'group') {
        return { ok: false, reason: '该工具仅限群聊' };
      }
      if (spec.scope === 'private' && event.chatType !== 'private') {
        return { ok: false, reason: '该工具仅限私聊' };
      }
      const viewer = viewerOf(event);
      if (!SAFE_SCOPE_KEY_RE.test(viewer.scopeKey)) return { ok: false, reason: '隐私墙拒绝该作用域' };
      const personaContext = turnPersonaContexts.get(event);
      const personaId = personaContext?.memoryMode === 'persona' ? personaContext.personaId : undefined;
      try {
        options.privacy.clause(viewer, 'a', { personaContext });
      } catch {
        return { ok: false, reason: '隐私墙拒绝该作用域' };
      }

      // 2) tools/pre-execute 与 ctx.approval；高危动作 fail-closed。
      let approvalGranted = false;
      if (options.preExecute) {
        const decision = await options.preExecute({
          toolName: name,
          plugin: 'kernel',
          args,
          event,
          signal: call.signal,
        });
        call.signal.throwIfAborted();
        if (decision?.kind === 'deny') return { ok: false, reason: decision.reason };
        if (decision?.kind === 'ask') {
          approvalGranted = await askApproval(
            name,
            args,
            event,
            call.signal,
            decision.reason ?? '高危工具执行审批',
          );
          if (!approvalGranted) return { ok: false, reason: '审批未通过' };
        }
      }
      if (name === 'memory_supersede' && !approvalGranted) {
        approvalGranted = await askApproval(
          name,
          args,
          event,
          call.signal,
          '记忆更替属于高危动作',
        );
        if (!approvalGranted) return { ok: false, reason: '审批未通过' };
      }

      call.signal.throwIfAborted();
      try {
        let result: string | ReplyContent;
        if (name === 'memory_save' || name === 'memory_supersede' || name === 'memory_recall') {
          const consent = memoryConsentSnapshot(options.db, viewer.scopeKey);
          if (consent.restricted([event.text, str(args, 'query'), str(args, 'content'), str(args, 'subjectKey')].join('\n'))) {
            return { ok: false, reason: '本人已限制该话题的记忆使用' };
          }
        }
        if (name === 'memory_recall') {
          const query = str(args, 'query');
          if (!query || !options.recall) return { ok: false, reason: '缺少检索能力' };
          const embedding = await options.recall.queryEmbedding?.(query, call.signal);
          call.signal.throwIfAborted();
          const recallQuery = {
            scopeKey: scopeKeyOf(event),
            viewer,
            personaContext,
            text: query,
            ...(embedding ? { embedding } : {}),
            limit: typeof args.limit === 'number' ? args.limit : 8,
          };
          const recalled = await (options.recall.recallAsync?.(recallQuery, call.signal) ?? options.recall.recall(recallQuery));
          call.signal.throwIfAborted();
          const self = personaContext && options.personas
            && PERSONA_SELF_SCOPE_RE.test(`persona:${personaContext.personaId}`)
            && options.personas.get(personaContext.personaId)
            ? options.personas.listSelfMemories(personaContext.personaId, 4)
            : [];
          const current = memoryConsentSnapshot(options.db, viewer.scopeKey);
          const formatted = formatExplicitRecall(recalled, self.filter(row => !current.restricted(row.content)), Math.min(maxChars, resultCharBudget));
          if (current.restricted(formatted.content)) return { ok: false, reason: '本人已限制该话题的记忆使用' };
          if (formatted.atomIds.length) options.onMemoryAccess?.(formatted.atomIds);
          return { ok: true, content: formatted.content, truncated: formatted.truncated };
        } else if (name === 'memory_evidence') {
          const atomId = str(args, 'atomId');
          result = atomId ? readMemoryEvidence(options.db, options.privacy, { atomId, viewer, personaContext }) : 'not_found';
          if (atomId && result !== 'not_found') options.onMemoryAccess?.([atomId]);
        } else if (name === 'memory_save') {
          const content = str(args, 'content');
          if (!content) return { ok: false, reason: '缺少记忆内容' };
          const subjectKey = str(args, 'subjectKey');
          if (args.target !== undefined && args.target !== 'conversation' && args.target !== 'persona_self') {
            return { ok: false, reason: 'target 必须是 conversation 或 persona_self' };
          }
          if (args.target === 'persona_self') {
            if (!personaContext || !options.personas || event.chatType !== 'group' || event.synthetic === true) {
              return { ok: false, reason: '跨会话自我记忆只能由已解析人格的真实群聊回合写入' };
            }
            const proposed = `${content}\n${subjectKey ?? ''}`.normalize('NFKC').toLowerCase();
            const sender = event.senderName?.trim().normalize('NFKC').toLowerCase();
            if ((sender && proposed.includes(sender)) || /(?:用户|群友|网友|私聊|他[的叫是]|她[的叫是]|\buser\b)/iu.test(proposed)) {
              return { ok: false, reason: '角色自我记忆不得包含用户身份或会话隐私' };
            }
            options.personas.addSelfMemory(personaContext.personaId, {
              content: args.content as string,
              origin: 'tool_memory_save',
              ...(args.subjectKey !== undefined ? { subjectKey: args.subjectKey as string } : {}),
            });
            return { ok: true, content: '角色自我记忆已保存', truncated: false };
          }
          const id = `tool-${randomUUID()}`;
          const sourceTrust = externalMemoryContext.has(event) ? 'external_tool' : 'model_or_third_party';
          const meta = { origin: 'tool_memory_save', sourceTrust };
          if (subjectKey) {
            const saved = writeUntrustedClaim(options.db, {
              newClaimId: id, scopeKey: scopeKeyOf(event), visibility: visibilityOf(event), content, subjectKey, personaId, meta,
            }, 'append');
            result = !saved ? '未新增记忆' : 'reviewId' in saved ? '记忆内容与高可信事实冲突，已提交人工审核' : '记忆已保存';
          } else {
            // 原子落盘 + FTS：进程崩在两步之间会留下"有原子、搜不到"的幽灵记忆。
            const save = options.db.transaction(() => {
              const info = options.db
                .prepare(
                  `INSERT INTO atoms
                     (id, kind, scope_key, visibility, content, author_id, author_name, meta, created_at, persona_id)
                   VALUES (?, 'utterance', ?, ?, ?, ?, ?, ?, ?, ?)`,
                )
                .run(
                  id,
                  scopeKeyOf(event),
                  visibilityOf(event),
                  content,
                  event.senderId,
                  event.senderName ?? null,
                  JSON.stringify(meta),
                  Date.now(),
                  personaId ?? null,
                );
              indexAtomFts(options.db, { seq: Number(info.lastInsertRowid), content });
            });
            save();
            result = '记忆已保存';
          }
        } else if (name === 'memory_supersede') {
          const content = str(args, 'content');
          const subjectKey = str(args, 'subjectKey');
          const targetAtomId = str(args, 'targetAtomId');
          if (!content || !subjectKey || !targetAtomId) return { ok: false, reason: '缺少更替参数' };
          const target = options.db.prepare<[string], { expires_at: number | null }>('SELECT expires_at FROM atoms WHERE id = ?').get(targetAtomId);
          const saved = writeUntrustedClaim(options.db, {
            scopeKey: scopeKeyOf(event),
            visibility: visibilityOf(event),
            content,
            subjectKey,
            personaId,
            meta: { origin: 'tool_memory_supersede', sourceTrust: externalMemoryContext.has(event) ? 'external_tool' : 'model_or_third_party' },
            targetAtomId,
            expiresAt: target?.expires_at ?? undefined,
          }, 'supersede');
          result = !saved ? '未更替记忆' : 'reviewId' in saved ? '记忆内容与高可信事实冲突，已提交人工审核' : '记忆已更替';
        } else if (name === 'read_inbound_file') {
          const reader = inboundFileReader(options.media);
          if (!reader) return { ok: false, reason: '缺少媒体库能力' };
          const assetId = str(args, 'assetId');
          if (!assetId) return { ok: false, reason: '缺少 assetId' };
          const file = await reader.readInboundFile({ assetId, viewer, currentInputs: turnInputIds.get(event) });
          if (!file) return { ok: false, reason: '文件不存在或当前会话无权读取' };
          const limitRaw = typeof args.maxChars === 'number' ? args.maxChars : 8000;
          const limit = Math.max(200, Math.min(20_000, Math.floor(limitRaw)));
          const label = `[文件 #${file.asset.sha256} ${fileDisplayName(file.asset)} (${file.asset.bytes} bytes)]`;
          if (!isTextFile(file.asset)) {
            result = `${label}\n该附件是二进制文件（.${file.asset.ext}），已安全保存在媒体库；当前只能读取文本类附件。`;
          } else {
            const text = new TextDecoder('utf-8', { fatal: false }).decode(file.data);
            if (text.includes('\u0000')) {
              result = `${label}\n该附件包含二进制内容，已拒绝直接展开。`;
            } else {
              result = `${label}\n${text.slice(0, limit)}${text.length > limit ? '\n[...文件内容过长已截断]' : ''}`;
            }
          }
        } else {
          if (!options.media) return { ok: false, reason: '缺少媒体能力' };
          const media = options.media;
          const scopeKey = scopeKeyOf(event);
          const now = Date.now();
          // 0) 单轮上限：同一轮里已经排入过一张图，第二次调用直接拒绝（不抛错，省掉多余工具轮次）。
          if (turnMemes.has(event)) {
            return { ok: false, reason: '本轮已经带过一张表情包了，用文字把话说完就好' };
          }
          // 1) 冷却：刚发过就直接让模型用文字回应，不抛错（抛错会触发额外工具轮次）。
          const lastSentAt = memeCooldown.get(scopeKey);
          if (lastSentAt !== undefined && now - lastSentAt < memeCooldownMs) {
            return { ok: false, reason: '刚刚才发过表情包，这次先用文字回应吧' };
          }
          // 2) 候选：mood + 可选画面描述走混合语义检索，再剔除该作用域最近 3 次发过的。
          const recent = memeHistory.get(scopeKey) ?? [];
          const tags = personaContext ? options.personas?.get(personaContext.personaId)?.preferences?.memeTags : undefined;
          const fresh = (list: readonly MediaAsset[]): MediaAsset[] =>
            list.filter(meme => !recent.includes(meme.sha256) && (!tags || tags.some(tag => meme.moodTags.includes(tag))));
          const mood = str(args, 'mood');
          if (!mood) return { ok: false, reason: '缺少 mood：请给 1–3 个情绪/场景词' };
          const query = str(args, 'query');
          const candidates = fresh(
            await media.searchMemesHybrid({
              text: query ? `${mood} ${query}` : mood,
              moodTags: [mood],
              scopeKey,
              viewer,
              limit: 8,
            }),
          );
          // 3) 没有达到相关度门槛的候选就到此为止：绝不"随便发一张最新的"凑数。
          // 4) 加权随机：越靠前的检索结果越可能被选中。
          const meme = pickWeighted(candidates);
          if (!meme) {
            return { ok: false, reason: '没有和这个情绪对得上的表情包，用文字回复就好' };
          }
          const { sha256, ext, scopeKey: origin } = meme;
          const permitted = () => {
            if (scopeKeyOf(event) !== scopeKey || event.chatType !== viewer.chatType) return false;
            const current = personaContext && options.personas?.get(personaContext.personaId);
            if (personaContext && (!current || current.memoryMode !== personaContext.memoryMode)) return false;
            if (current?.preferences?.memeTags && !current.preferences.memeTags.some(tag => meme.moodTags.includes(tag))) return false;
            return media.canSendAsMeme(sha256, viewerOf(event), origin) === true;
          };
          call.signal.throwIfAborted();
          if (meme.kind !== 'image' || meme.role !== 'meme' || meme.reviewStatus !== 'approved'
            || !(origin === scopeKey && meme.visibility === visibilityOf(event)
              || String(origin) === 'global' && meme.visibility === 'public' && meme.sourceAtomId === undefined)
            || !permitted()) return { ok: false, reason: '表情包授权已变化，请用文字回应' };
          const image = media.blobPath(sha256, ext);
          // 只有真正排进本轮发送队列，才消耗冷却/去重历史/touch。
          media.touch(sha256, now, origin);
          memeCooldown.set(scopeKey, now);
          memeHistory.set(scopeKey, [...recent, sha256].slice(-MEME_HISTORY_LIMIT));
          turnMemes.set(event, { vault: media, image, permitted });
          const caption = meme.caption?.trim();
          result = {
            text:
              `已选定表情包${caption ? `「${caption}」` : ''}，将随本轮回复发出；` +
              '你可以配一句简短回应，也可以直接留空只发这张表情包，不要输出文件路径或 JSON。',
            images: [image],
          };
        }
        const truncated = truncate(result, maxChars);
        return { ok: true, content: truncated.content, truncated: truncated.truncated };
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}
