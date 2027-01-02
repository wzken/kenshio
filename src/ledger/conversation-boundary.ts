import type { Database } from 'better-sqlite3';
import type { Context, PersonaContext, UnifiedImpulse } from '../contracts.ts';
import { memoryConsentSql, modelUseSql } from './memory-consent.ts';
import { createPrivacyWall } from './privacy.ts';
import { parseScopeKey } from './scope-key.ts';

/** 只收窄本人的近期窗；不是可恢复的权限、提示或消息副本。 */
export interface ConversationBoundary {
  floorSeq: number;
  excludedSeqs: number[];
}

export type BoundaryAction = { kind: 'reset' } | { kind: 'status' } | { kind: 'restore' } | { kind: 'back'; count: number };

const ddl = `CREATE TABLE conversation_boundaries (
  view_key TEXT PRIMARY KEY NOT NULL,
  checkpoints TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(checkpoints)),
  current_view TEXT CHECK(current_view IS NULL OR json_valid(current_view)),
  previous_view TEXT CHECK(previous_view IS NULL OR json_valid(previous_view))
)`;
const installed = new WeakSet<Database>();
const checkpointLimit = 32;
const maxExcluded = 4096;

export function installConversationBoundary(ctx: Pick<Context, 'storage'>): void {
  const { db } = ctx.storage;
  ctx.storage.ensureSchema('conversation-boundary', 1, ['conversation_boundaries'], [ddl]);
  const definition = db.prepare<[], string>("SELECT sql FROM main.sqlite_schema WHERE type='table' AND name='conversation_boundaries'")
    .pluck().get();
  if (definition !== ddl) throw new Error('会话检查点表结构不匹配');
  installed.add(db);
}

function viewKey(impulse: UnifiedImpulse, persona: PersonaContext) {
  const scope = parseScopeKey(impulse.scopeKey);
  const thread = impulse.meta?.threadId;
  if (!scope || scope.network !== impulse.network || scope.chatType !== impulse.chatType || impulse.scopeKey.length > 512
    || impulse.observeOnly || impulse.kind !== 'message' || impulse.meta?.origin !== 'inbound'
    || !impulse.adapterId || !impulse.senderId || impulse.senderId === 'unknown' || !/^[A-Za-z0-9_.@-]{1,128}$/u.test(impulse.senderId)
    || (thread !== undefined && (typeof thread !== 'string' || !thread.trim() || thread.length > 128))
    || !persona.personaId?.trim() || !['shared', 'persona'].includes(persona.memoryMode)) return;
  return JSON.stringify([impulse.scopeKey, impulse.adapterId, impulse.senderId, thread ?? null, persona.memoryMode, persona.personaId]);
}

function validSeqs(value: unknown, floor: number): value is number[] {
  return Array.isArray(value) && value.length <= maxExcluded && value.every((seq, i) =>
    Number.isSafeInteger(seq) && seq > (i ? value[i - 1] : floor));
}

function decode(raw: string | null): ConversationBoundary {
  if (raw === null) return { floorSeq: 0, excludedSeqs: [] };
  const view = JSON.parse(raw) as ConversationBoundary;
  if (!Number.isSafeInteger(view.floorSeq) || view.floorSeq < 0 || !validSeqs(view.excludedSeqs, view.floorSeq)) {
    throw new Error('会话边界无效');
  }
  return view;
}

function checkpoints(raw: string): number[][] {
  const turns: unknown = JSON.parse(raw);
  if (!Array.isArray(turns) || turns.length > checkpointLimit
    || !turns.every(turn => validSeqs(turn, 0) && turn.length >= 2)) throw new Error('会话检查点无效');
  return turns;
}

export function readBoundary(db: Database, impulse: UnifiedImpulse, personaContext: PersonaContext): ConversationBoundary | undefined {
  const key = viewKey(impulse, personaContext);
  if (!key || !installed.has(db)) return;
  try {
    const row = db.prepare<[string], { current_view: string | null }>('SELECT current_view FROM conversation_boundaries WHERE view_key=?').get(key);
    if (!row) return;
    const view = decode(row.current_view);
    if (view.floorSeq || view.excludedSeqs.length) return view;
  } catch {
    // 已装配却无法核实限制时，不能把损坏解释为允许重放全部历史。
    return { floorSeq: Number.MAX_SAFE_INTEGER, excludedSeqs: [] };
  }
}

function filters(db: Database, impulse: UnifiedImpulse, personaContext: PersonaContext) {
  const { scopeKey, network, chatType } = impulse;
  const wall = createPrivacyWall(db).clause({ scopeKey, network, chatType }, 'a', { personaContext });
  return {
    sql: `a.scope_key=? AND a.kind='utterance' AND a.is_active=1 AND ${wall.sql} AND a.visibility=? AND a.adapter_id=?`,
    params: [scopeKey, ...wall.params, chatType === 'private' ? 'private' : 'group_shared', impulse.adapterId],
  };
}

/** 群友的原话也属于本人可见的现场。回复只继承同分区可用原话的话题，不能把缺失的父消息当作主聊天。 */
function resetView(db: Database, impulse: UnifiedImpulse, persona: PersonaContext, current: ConversationBoundary) {
  const wall = filters(db, impulse, persona);
  const thread = impulse.meta?.threadId ?? null;
  const inbound = (alias: 'a' | 'parent') => `${alias}.author_id IS NOT NULL AND json_extract(${alias}.meta,'$.origin')='inbound'
    AND json_type(${alias}.meta,'$.source') IS NULL AND json_extract(${alias}.meta,'$.threadId') IS ?
    AND json_type(${alias}.meta,'$.personalEvidence') IS NULL AND json_type(${alias}.meta,'$.companionEvidence') IS NULL`;
  const floorSeq = db.prepare<unknown[], number>(`SELECT coalesce(max(a.seq),0) FROM atoms a
    WHERE ${wall.sql} AND a.seq>? AND a.seq NOT IN (SELECT value FROM json_each(?)) AND CASE WHEN ${memoryConsentSql('a')} THEN
      CASE WHEN a.author_id IS NULL AND json_extract(a.meta,'$.source')='reply.send' THEN EXISTS (
        SELECT 1 FROM atoms parent WHERE json_type(a.meta,'$.impulseId')='text'
          AND parent.id=json_extract(a.meta,'$.impulseId') AND parent.seq<a.seq
          AND parent.kind='utterance' AND parent.is_active=1 AND parent.scope_key=a.scope_key
          AND parent.adapter_id=a.adapter_id AND parent.visibility=a.visibility AND parent.persona_id IS a.persona_id
          AND CASE WHEN ${memoryConsentSql('parent')} THEN ${inbound('parent')} END)
      ELSE ${inbound('a')} END END`).pluck().get(...wall.params, current.floorSeq, JSON.stringify(current.excludedSeqs), thread, thread);
  if (floorSeq === undefined || floorSeq <= current.floorSeq) return;
  // Pending input must not advance the floor or consume undo on its own. If
  // a reset really occurred, fence off the author's older, unfinished input
  // as well: it can otherwise still supply an in-flight private tone hint.
  const excluded = new Set(current.excludedSeqs.filter(seq => seq > floorSeq));
  const pending = db.prepare<unknown[], number>(`SELECT a.seq FROM atoms a WHERE ${wall.sql} AND a.seq>?
    AND a.author_id=? AND CASE WHEN json_valid(a.meta) THEN json_extract(a.meta,'$.modelUse')='pending'
      AND ${inbound('a')} END ORDER BY a.seq LIMIT ?`).pluck()
    .all(...wall.params, floorSeq, impulse.senderId, thread, maxExcluded + 1);
  for (const seq of pending) excluded.add(seq);
  const excludedSeqs = [...excluded].sort((a, b) => a - b);
  if (!validSeqs(excludedSeqs, floorSeq)) throw new Error('无法核实换话题范围');
  return { floorSeq, excludedSeqs };
}

/** 仅供普通回合确认送达且结算输入后调用。合并与 steer 用实际入账 ID，
 * 其他发言人的补充不随发起人回退。只读序号，不读取原文或 trace。 */
export function recordCheckpoint(db: Database, impulse: UnifiedImpulse, personaContext: PersonaContext,
  inputIds: readonly string[], replyIds: readonly string[]): void {
  const key = viewKey(impulse, personaContext);
  if (!key || impulse.skipMemory || !installed.has(db) || !inputIds.includes(impulse.id) || !replyIds.length) return;
  const wall = filters(db, impulse, personaContext);
  // 从本轮少量 ID 逐个查主键，不能为了排序在大群逐轮扫描整个分区。
  const source = `FROM json_each(?) ids CROSS JOIN atoms a ON a.id=ids.value
    WHERE ${wall.sql} AND ${modelUseSql('a')}`;
  db.transaction(() => {
    const inputs = db.prepare<unknown[], { id: string; seq: number }>(`SELECT a.id, a.seq ${source}
      AND a.author_id=? AND json_extract(a.meta,'$.origin')='inbound'
      AND json_extract(a.meta,'$.threadId') IS ? AND json_extract(a.meta,'$.observed') IS NOT 1 ORDER BY a.seq`)
      .all(JSON.stringify(inputIds), ...wall.params, impulse.senderId, impulse.meta?.threadId ?? null);
    if (!inputs.some(row => row.id === impulse.id)) return;
    // 普通 reply.send 的幂等键以本轮 impulseId + ':' 开头。在主键范围内核对
    // 已送达的 outbox 和对应助手原子，不能凭相邻消息、平台消息号或模型措辞推断。
    const replies = db.prepare<unknown[], number>(`SELECT a.seq ${source}
        AND a.author_id IS NULL AND json_extract(a.meta,'$.source')='reply.send' AND json_extract(a.meta,'$.impulseId')=?
        AND EXISTS (SELECT 1 FROM effect_outbox o WHERE o.scope_key=a.scope_key AND o.atom_id=a.id
          AND o.idempotency_key>=? AND o.idempotency_key<? AND o.status='delivered') ORDER BY a.seq`).pluck()
      .all(JSON.stringify(replyIds), ...wall.params, impulse.id, `${impulse.id}:`, `${impulse.id};`);
    if (replies.length !== replyIds.length) return;
    const turn = [...inputs.map(row => row.seq), ...replies];
    if (!validSeqs(turn, 0)) return;
    const row = db.prepare<[string], { checkpoints: string }>('SELECT checkpoints FROM conversation_boundaries WHERE view_key=?').get(key);
    const recent = checkpoints(row?.checkpoints ?? '[]');
    if (recent.some(previous => previous.includes(replies[0]))) return;
    recent.unshift(turn);
    db.prepare(`INSERT INTO conversation_boundaries (view_key,checkpoints) VALUES (?,?)
      ON CONFLICT(view_key) DO UPDATE SET checkpoints=excluded.checkpoints`)
      .run(key, JSON.stringify(recent.slice(0, checkpointLimit)));
  }).immediate();
}

interface State { current_view: string | null; previous_view: string | null; checkpoints: string }

/** 一层撤销只替换手动筛选；期间新增的检查点、许可、拒绝与撤回状态都不回滚。 */
export function applyBoundary(db: Database, impulse: UnifiedImpulse, persona: PersonaContext, action: BoundaryAction): string {
  const key = viewKey(impulse, persona);
  if (!key || impulse.skipMemory || !installed.has(db)) return '当前会话无法使用检查点，未更改上下文。';
  return db.transaction(() => {
    const row = db.prepare<[string], State>('SELECT current_view,previous_view,checkpoints FROM conversation_boundaries WHERE view_key=?').get(key);
    const current = decode(row?.current_view ?? null);
    const undo = row?.previous_view == null ? undefined : decode(row.previous_view);
    if (action.kind === 'status') {
      const mode = current.floorSeq ? '已换话题' : '默认窗口';
      const detail = current.excludedSeqs.length ? (current.floorSeq ? '，已排除部分消息' : '，已回退') : '';
      return `你的近期上下文：${mode}${detail}。${undo ? '可用 /恢复上下文 撤销上一次操作。' : ''}`;
    }
    let next: ConversationBoundary;
    let result: string;
    if (action.kind === 'restore') {
      if (!undo) return '没有可撤销的上下文操作。';
      next = undo;
      result = '已撤销你上一次上下文操作，仍遵守当前记忆权限。';
    } else if (action.kind === 'reset') {
      const reset = resetView(db, impulse, persona, current);
      if (!reset) return '你的近期上下文已经是新话题。';
      next = reset;
      result = '已为你开启新话题，旧消息不再带入近期窗口。';
    } else {
      if (!Number.isInteger(action.count) || action.count < 1 || action.count > 10) return '回退轮数只能是 1 到 10 的整数。';
      const excluded = new Set(current.excludedSeqs);
      const chosen = checkpoints(row?.checkpoints ?? '[]')
        .filter(turn => turn.every(seq => seq > current.floorSeq && !excluded.has(seq))).slice(0, action.count);
      if (chosen.length !== action.count) return `当前仅有 ${chosen.length} 轮可回退，未更改上下文。`;
      const excludedSeqs = [...current.excludedSeqs, ...chosen.flat()].sort((a, b) => a - b);
      if (!validSeqs(excludedSeqs, current.floorSeq)) return '回退范围过大，未更改上下文。可以另开新话题。';
      next = { ...current, excludedSeqs };
      result = `已从你的近期窗口回退 ${action.count} 轮，不会撤销已执行的操作。`;
    }
    const write = db.prepare(`INSERT INTO conversation_boundaries (view_key,current_view,previous_view) VALUES (?,?,?)
      ON CONFLICT(view_key) DO UPDATE SET current_view=excluded.current_view,previous_view=excluded.previous_view`)
      .run(key, JSON.stringify(next), action.kind === 'restore' ? null : JSON.stringify(current));
    if (write.changes !== 1) throw new Error('未保存会话边界');
    return result;
  }).immediate();
}
