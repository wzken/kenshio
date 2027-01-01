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
  seq: number;
  content: string;
  author_id: string | null;
  author_name: string | null;
  enriched_text: string | null;
  source: string | null;
}

interface WindowRow extends AtomWindowRow {
  observed: boolean;
}

interface FocusRow {
  id: string;
  messageId: string | null;
  threadId: string | null;
  origin: string | null;
  impulseId: string | null;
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
    const focusColumns = focus ? `a.id, a.message_id AS messageId,
        json_extract(a.meta, '$.socialTarget') AS socialTarget,
        json_extract(a.meta, '$.threadId') AS threadId, json_extract(a.meta, '$.origin') AS origin,
        json_extract(a.meta, '$.impulseId') AS impulseId, json_extract(a.meta, '$.platformMessageId') AS platformMessageId,` : '';
    // Filter native threads before LIMIT. Otherwise unrelated traffic can
    // crowd every useful message out of this conversation's candidate set.
    const topicSql = focus ? ` AND CASE WHEN json_valid(a.meta) THEN
      CASE WHEN a.author_id IS NULL AND json_extract(a.meta,'$.source')='reply.send' THEN EXISTS (
        SELECT 1 FROM atoms parent WHERE parent.id=json_extract(a.meta,'$.impulseId')
          AND parent.scope_key=a.scope_key AND parent.visibility=a.visibility AND parent.persona_id IS a.persona_id
          AND CASE WHEN json_valid(parent.meta) THEN json_extract(parent.meta,'$.threadId') IS ? ELSE 0 END)
      ELSE json_extract(a.meta,'$.threadId') IS ? END ELSE 0 END` : '';
    const baseSql = `SELECT ${focusColumns} a.seq, a.content, a.author_id, a.author_name, a.enriched_text,
        CASE WHEN json_valid(a.meta) THEN json_extract(a.meta, '$.source') END AS source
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
    const linesOf = (inputRows: readonly WindowRow[]): string[] => inputRows.map((row) => {
      const author = row.source === 'reply.send' ? '助手' : row.author_name ?? row.author_id ?? '群友';
      const enriched = row.enriched_text ? `\n  富化：${row.enriched_text}` : '';
      return `[${row.seq}] ${author}: ${row.content}${enriched}`;
    });

    const allLines = linesOf(rows);
    // 预计算后缀字符数与活跃条数，消除 O(N^2) 重复格式化与切片。
    const suffixChars = new Int32Array(rows.length + 1);
    const suffixActive = new Int32Array(rows.length + 1);
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      suffixChars[i] = suffixChars[i + 1]! + allLines[i]!.length + 1;
      suffixActive[i] = suffixActive[i + 1]! + (rows[i]!.observed ? 0 : 1);
    }
    const fitsFrom = (start: number): boolean => {
      if (header.length + suffixChars[start]! > budget) return false;
      return suffixActive[start]! <= activeLimit;
    };

    // 触顶才批量推进 floor（约 30%），其余轮次顶部字节保持不变。
    let startIndex = 0;
    if (!fitsFrom(0) && rows.length > 1) {
      let evictCount = Math.max(1, Math.ceil(rows.length * WINDOW_EVICT_RATIO));
      while (evictCount < rows.length && !fitsFrom(evictCount)) evictCount += 1;
      if (evictCount >= rows.length) evictCount = rows.length - 1;
      if (!focus && !input.boundary && (cachedFloor === undefined || rows[evictCount - 1]!.seq > cachedFloor)) {
        if (windowFloors.size >= 512 && !windowFloors.has(windowKey)) {
          const oldest = windowFloors.keys().next().value;
          if (oldest !== undefined) windowFloors.delete(oldest);
        }
        windowFloors.set(windowKey, rows[evictCount - 1]!.seq);
      }
      startIndex = evictCount;
      rows = rows.slice(evictCount);
    }

    const lines = startIndex > 0 ? allLines.slice(startIndex) : allLines;
    // 预算仍不足时从最旧裁剪：倒序累加，精确计算换行符避免 off-by-1 误删。
    const kept: string[] = [];
    let activeCount = 0;
    let observeCount = 0;
    let used = header.length;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]!;
      const remaining = budget - used - 1;
      if (remaining <= 0 || (line.length > remaining && kept.length > 0)) break;
      const keptLine = line.slice(0, remaining);
      used += keptLine.length + 1;
      kept.push(keptLine);
      if (rows[i]!.observed) observeCount += 1;
      else activeCount += 1;
    }
    const text = [header, ...kept.reverse()].join('\n');
    return { ...segment(2, 'recent_window', text), activeCount, observeCount };
  }


  return { buildWindow, maxObserve: MAX_OBSERVE };
}
