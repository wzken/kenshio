import type { Database } from 'better-sqlite3';
import type { RecentHistoryService, RecentHistoryWindow, WorkingMemoryInput, WorkingMemoryOptions } from '../contracts.ts';
import { createPrivacyWall } from './privacy.ts';
import { memoryConsentSnapshot, memoryConsentSql } from './memory-consent.ts';

const PRIVATE_DEFAULTS = { activeLimit: 24, observeLimit: 8, recentCharBudget: 8000 };
const GROUP_DEFAULTS = { activeLimit: 16, observeLimit: 10, recentCharBudget: 6000 };
const MIN_OBSERVE = 5;
const MAX_OBSERVE = 10;
/** Advance the oldest boundary in batches to keep the history prefix stable. */
const WINDOW_EVICT_RATIO = 0.3;

interface AtomWindowRow {
  id: string;
  seq: number;
  visibility: string;
  adapter_id: string | null;
  content: string;
  author_id: string | null;
  author_name: string | null;
  enriched_text: string | null;
  source: string | null;
  threadId: string | null;
  origin: string | null;
  impulseId: string | null;
  sourceImpulseIds: string | null;
}

interface WindowRow extends AtomWindowRow {
  observed: boolean;
}

interface FocusRow {
  messageId: string | null;
  platformMessageId: string | null;
  socialTarget: string | null;
}

/** Only intersect an already visible window. No secondary lookup by a platform
 * id, which can collide across groups or adapters. Assistant replies inherit
 * their topic from the actual in-window impulse, never from message adjacency. */
function focusedRows(rows: (WindowRow & FocusRow)[], focus: NonNullable<WorkingMemoryInput['recentFocus']>) {
  const related = new Set(focus.relatedIds?.slice(-32));
  const sources = new Map<string, WindowRow & FocusRow>();
  for (const row of rows) {
    if (row.origin === 'inbound' && row.author_id && !row.source && row.threadId === (focus.threadId ?? null)) {
      sources.set(row.id, row);
    }
  }
  const mentioned = (id: string | null) => !!id && related.has(id);
  return rows.filter(row => {
    const reply = row.source === 'reply.send' && row.author_id === null;
    const source = sources.get(reply ? row.impulseId ?? '' : row.id);
    if (!source) return false;
    if (focus.groupReview) return true;
    if (focus.replyTo && (focus.replyTo === source.messageId || (reply && focus.replyTo === row.platformMessageId))) return true;
    if (focus.requester !== undefined && source.author_id !== focus.requester) return false;
    if (source.socialTarget === null ? /[@＠]/u.test(source.content)
      : source.socialTarget !== 'bot' && source.socialTarget !== 'open') return false;
    return (!related.size && !focus.replyTo) || mentioned(source.messageId) || (reply && mentioned(row.platformMessageId));
  });
}

interface Charge { row: WindowRow; chars: number; active: number; count: number }

/** Only earlier, independently visible inputs can be parents. The primary
 * stays mandatory even when the merge/steer list does not repeat it. */
function replyCharge(row: WindowRow, sources: ReadonlyMap<string, Charge>): Charge | undefined {
  const primary = row.impulseId && sources.get(row.impulseId);
  if (!primary || row.author_id !== null || primary.row.visibility !== row.visibility
    || (row.adapter_id && primary.row.adapter_id && primary.row.adapter_id !== row.adapter_id)) return;
  if (row.sourceImpulseIds === null) return primary;
  // SQLite -> preserves the JSON type, including explicit null and strings
  // containing serialized arrays; neither is a missing optional field.
  const ids: unknown = JSON.parse(row.sourceImpulseIds);
  if (!Array.isArray(ids) || !ids.length) return;
  let earliest = primary;
  for (const id of ids) {
    const source = typeof id === 'string' && id && sources.get(id);
    if (!source || source.row.threadId !== primary.row.threadId || source.row.visibility !== row.visibility
      || source.row.adapter_id !== primary.row.adapter_id) return;
    if (source.row.seq < earliest.row.seq) earliest = source;
  }
  return earliest;
}

/** Each reply is evicted with its earliest required input. Charge that input
 * for the reply, but keep the lines in their original (possibly interleaved) order. */
function budgetWindow(rows: WindowRow[], header: string, budget: number, activeLimit: number) {
  const sources = new Map<string, Charge>();
  const charges: Charge[] = [];
  const lines: { text: string; charge: Charge; observed: boolean }[] = [];
  let chars = header.length;
  let active = 0;
  for (const row of rows) {
    const assistant = row.source === 'reply.send';
    let charge: Charge | undefined;
    // Old unlinked rows keep their existing non-focused semantics. A broken
    // link is not an unlinked row; never substitute a nearby message for it.
    if (assistant && (row.impulseId !== null || row.sourceImpulseIds !== null)) {
      charge = replyCharge(row, sources);
      if (!charge) continue;
    } else {
      charge = { row, chars: 0, active: 0, count: 0 };
      charges.push(charge);
      if (row.origin === 'inbound' && row.author_id && row.source === null) sources.set(row.id, charge);
    }
    const author = assistant ? '助手' : row.author_name ?? row.author_id ?? '群友';
    const enriched = row.enriched_text ? `\n  富化：${row.enriched_text}` : '';
    const text = `[${row.seq}] ${author}: ${row.content}${enriched}`;
    lines.push({ text, charge, observed: row.observed });
    charge.count++;
    charge.chars += text.length + 1;
    chars += text.length + 1;
    if (!row.observed) { charge.active++; active++; }
  }

  // Evict about 30% on overflow, counting dependent replies in the batch.
  // Keep at least the latest independent line, clipping only that line if needed.
  const over = () => chars > budget || active > activeLimit;
  let floor: number | undefined;
  if (over()) {
    let batch = Math.ceil(lines.length * WINDOW_EVICT_RATIO);
    for (let i = 0; i < charges.length - 1 && (batch > 0 || over()); i++) {
      const charge = charges[i]!;
      floor = charge.row.seq;
      batch -= charge.count;
      chars -= charge.chars;
      active -= charge.active;
    }
  }
  const kept = lines.filter(line => floor === undefined || line.charge.row.seq > floor);
  if (over()) {
    const last = kept[0]!;
    const text = budget > header.length + 1 ? `${header}\n${last.text}`.slice(0, budget) : header;
    const count = Number(text !== header);
    return { floor, text, activeCount: last.observed ? 0 : count, observeCount: last.observed ? count : 0 };
  }
  return { floor, text: [header, ...kept.map(line => line.text)].join('\n'), activeCount: active, observeCount: kept.length - active };
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  const raw = Number.isFinite(value) ? Math.floor(value as number) : fallback;
  return Math.max(min, Math.min(max, raw));
}

function segment(index: 2, name: 'recent_window', text: string) {
  return { index, name, text, chars: text.length };
}

/** Read recent conversation independently of long-term indexing and distillation. */
export function createRecentHistoryService(
  db: Database,
  options: Omit<WorkingMemoryOptions, 'recentHistory'> = {},
): RecentHistoryService {
  const privacy = createPrivacyWall(db);
  const windowFloors = new Map<string, number>();

  function buildWindow(input: WorkingMemoryInput, currentSeq: number): RecentHistoryWindow {
    const defaults = input.viewer.chatType === 'private' ? PRIVATE_DEFAULTS : GROUP_DEFAULTS;
    const activeLimit = clampInt(input.activeLimit, clampInt(options.activeLimit, defaults.activeLimit, 1, 200), 1, 200);
    const observeLimit = clampInt(input.observeLimit,
      clampInt(options.observeLimit, defaults.observeLimit, MIN_OBSERVE, MAX_OBSERVE), MIN_OBSERVE, MAX_OBSERVE);
    const budget = clampInt(input.recentCharBudget,
      clampInt(options.recentCharBudget, defaults.recentCharBudget, 0, 200_000), 0, 200_000);
    const header = '### 近期现场窗';
    if (budget <= header.length) {
      return { ...segment(2, 'recent_window', header.slice(0, budget)), activeCount: 0, observeCount: 0 };
    }
    const clause = privacy.clause(input.viewer, 'a', { personaContext: input.personaContext });
    const consent = memoryConsentSnapshot(db, input.scopeKey);
    const windowKey = JSON.stringify([input.scopeKey, input.personaContext?.memoryMode === 'persona'
      ? input.personaContext.personaId : null]);
    const focus = input.viewer.chatType === 'group' || input.viewer.network.startsWith('telegram') ? input.recentFocus : undefined;
    // A compact or topic-specific turn must not evict context for a later full turn.
    const cachedFloor = focus || input.boundary ? undefined : windowFloors.get(windowKey);
    // Replay/Fork 可能回溯历史 currentSeq：仅当 floor < currentSeq 时生效，避免静默清空窗口。
    const floor = cachedFloor !== undefined && cachedFloor < currentSeq ? cachedFloor : undefined;
    const floorSql = input.boundary ? ' AND a.seq > ? AND a.seq NOT IN (SELECT value FROM json_each(?))'
      : floor === undefined ? '' : ' AND a.seq > ?';
    const focusColumns = focus ? `a.message_id AS messageId,
        json_extract(a.meta, '$.socialTarget') AS socialTarget,
        json_extract(a.meta, '$.platformMessageId') AS platformMessageId,` : '';
    // Filter native threads before LIMIT. Otherwise unrelated traffic can
    // crowd every useful message out of this conversation's candidate set.
    const topicSql = focus ? ` AND CASE WHEN json_valid(a.meta) THEN
      CASE WHEN a.author_id IS NULL AND json_extract(a.meta,'$.source')='reply.send' THEN EXISTS (
        SELECT 1 FROM atoms parent WHERE parent.id=json_extract(a.meta,'$.impulseId')
          AND parent.scope_key=a.scope_key AND parent.visibility=a.visibility AND parent.persona_id IS a.persona_id
          AND CASE WHEN json_valid(parent.meta) THEN json_extract(parent.meta,'$.threadId') IS ? ELSE 0 END)
      ELSE json_extract(a.meta,'$.threadId') IS ? END ELSE 0 END` : '';
    const baseSql = `SELECT ${focusColumns} a.id, a.seq, a.visibility, a.adapter_id, a.content, a.author_id, a.author_name, a.enriched_text,
        json_extract(a.meta, '$.source') AS source, json_extract(a.meta, '$.origin') AS origin,
        json_extract(a.meta, '$.threadId') AS threadId,
        CASE WHEN json_type(a.meta,'$.impulseId')='text' THEN json_extract(a.meta,'$.impulseId')
          WHEN json_type(a.meta,'$.impulseId') IS NOT NULL THEN '' END AS impulseId,
        a.meta -> '$.sourceImpulseIds' AS sourceImpulseIds
      FROM atoms a
       WHERE a.seq < ? AND a.scope_key = ? AND a.kind = 'utterance'
        AND CASE WHEN json_valid(a.meta) THEN json_type(a.meta,'$.personalEvidence') IS NULL
          AND json_type(a.meta,'$.companionEvidence') IS NULL ELSE 0 END
        AND ${clause.sql}${floorSql} AND ${memoryConsentSql('a')}${topicSql}`;
    const windowParams = [currentSeq, input.scopeKey, ...clause.params,
      ...(input.boundary ? [input.boundary.floorSeq, JSON.stringify(input.boundary.excludedSeqs)] : floor === undefined ? [] : [floor]),
      ...(focus ? [focus.threadId ?? null, focus.threadId ?? null] : [])];
    const activeQueryLimit = Math.min(200, Math.max(activeLimit + 8, activeLimit * 3));

    const activeRows = db
      .prepare(
        `${baseSql}
         AND COALESCE(CASE WHEN json_valid(a.meta) THEN json_extract(a.meta, '$.observed') END, 0) <> 1
         ORDER BY a.seq DESC LIMIT ?`,
      )
      .all(...windowParams, activeQueryLimit) as AtomWindowRow[];
    const observedRows = db
      .prepare(
        `${baseSql}
         AND COALESCE(CASE WHEN json_valid(a.meta) THEN json_extract(a.meta, '$.observed') END, 0) = 1
         ORDER BY a.seq DESC LIMIT ?`,
      )
      .all(...windowParams, observeLimit) as AtomWindowRow[];

    let rows: WindowRow[] = [
      ...activeRows.map((row) => ({ ...row, observed: false })),
      ...observedRows.map((row) => ({ ...row, observed: true })),
    ].filter(row => !consent.restricted(`${row.content}\n${row.enriched_text ?? ''}`)).sort((a, b) => a.seq - b.seq);
    if (focus) rows = focusedRows(rows as (WindowRow & FocusRow)[], focus);
    const result = budgetWindow(rows, header, budget, activeLimit);
    if (!focus && !input.boundary && result.floor !== undefined && (cachedFloor === undefined || result.floor > cachedFloor)) {
      if (windowFloors.size >= 512 && !windowFloors.has(windowKey)) {
        const oldest = windowFloors.keys().next().value;
        if (oldest !== undefined) windowFloors.delete(oldest);
      }
      windowFloors.set(windowKey, result.floor);
    }
    return { ...segment(2, 'recent_window', result.text), activeCount: result.activeCount, observeCount: result.observeCount };
  }


  return { buildWindow, maxObserve: MAX_OBSERVE };
}
