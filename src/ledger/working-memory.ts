import type { Database } from 'better-sqlite3';
import { PERSONA_SELF_SCOPE_RE } from '../contracts.ts';
import type {
  ChatMessage,
  WorkingMemoryAssembler,
  WorkingMemoryFrame,
  WorkingMemoryInput,
  WorkingMemoryOptions,
  WorkingMemorySegment,
  Segment4PromptOptions,
} from '../contracts.ts';
import { createPrivacyWall, SAFE_SCOPE_KEY_RE } from './privacy.ts';
import { createPersonaStore } from './personas.ts';

/**
 * 4 段式 WorkingMemoryAssembler。
 *
 * [1] 稳态锚点：人格正文 + beginDialogs + 按 name 排序的常驻工具 + 按 key 排序的低频 core_blocks；
 * [2] 近期现场窗：直查 atoms（活跃交互 + `meta.observed=true` 的旁听原文），完整保留富化文本；
 * [3] 尾部自动工作记忆：由 Recall 产出，永远在 [2] 之后；
 * [4] 当前刺激：当前文本/富化/引用/精确时间。
 *
 * Segment 1 是唯一的系统前缀；Segment 2/3/4 按真实消息历史边界下传。
 */

const DEFAULT_ACTIVE_LIMIT = 12;
const DEFAULT_OBSERVE_LIMIT = 8;
const DEFAULT_RECENT_CHAR_BUDGET = 4000;
const DEFAULT_CORE_BLOCK_LIMIT = 4;
const MIN_OBSERVE = 5;
const MAX_OBSERVE = 10;
/** 窗口触顶时一次性淘汰的最旧比例；批量推进避免顶部逐条滑动击穿缓存。 */
const WINDOW_EVICT_RATIO = 0.3;
/** 4 段拼接的稳定分隔符：两行空行，避免段边界与段内换行混淆。 */
const SEGMENT_SEPARATOR = '\n\n';
const DEFAULT_SEGMENT4_OPTIONS: Readonly<Segment4PromptOptions> = {
  datetimeSystemPrompt: true,
  identifier: false,
  groupNameDisplay: false,
  promptPrefix: '{{prompt}}',
};

interface PersonaRow {
  id: string;
  body: string;
  begin_dialogs: string;
}

interface CoreBlockRow {
  key: string;
  label: string;
  content: string;
}

interface WindowSegment extends WorkingMemorySegment {
  activeCount: number;
  observeCount: number;
}

interface WindowRow extends AtomWindowRow {
  observed: boolean;
}

interface AtomWindowRow {
  seq: number;
  content: string;
  author_id: string | null;
  author_name: string | null;
  enriched_text: string | null;
  meta: string;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  const raw = Number.isFinite(value) ? Math.floor(value as number) : fallback;
  return Math.max(min, Math.min(max, raw));
}

function parseDialogs(raw: string): ChatMessage[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const dialogs: ChatMessage[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const record = item as { role?: unknown; content?: unknown };
      if (typeof record.role !== 'string' || typeof record.content !== 'string') continue;
      if (!['system', 'user', 'assistant', 'tool'].includes(record.role)) continue;
      dialogs.push({ role: record.role as ChatMessage['role'], content: record.content });
    }
    return dialogs;
  } catch {
    return [];
  }
}

function segment(
  index: WorkingMemorySegment['index'],
  name: WorkingMemorySegment['name'],
  text: string,
): WorkingMemorySegment {
  return { index, name, text, chars: text.length };
}

const WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'] as const;

function normalizeOffset(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (trimmed === 'GMT' || trimmed === 'UTC') return '+00:00';
  const match = /^(?:GMT|UTC)?([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(trimmed);
  if (!match) return undefined;
  return `${match[1]}${match[2].padStart(2, '0')}:${(match[3] ?? '00').padStart(2, '0')}`;
}

function formatLocalTimestamp(timestamp: number, timeZone?: string): string {
  const date = new Date(timestamp);
  const tz = timeZone?.trim();
  if (tz) {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
        timeZoneName: 'longOffset',
      }).formatToParts(date);
      const map = new Map(parts.map((part) => [part.type, part.value]));
      const year = map.get('year');
      const month = map.get('month');
      const day = map.get('day');
      const rawHour = map.get('hour');
      const minute = map.get('minute');
      const second = map.get('second');
      const offset = normalizeOffset(map.get('timeZoneName'));
      if (year && month && day && rawHour && minute && second && offset) {
        const hour = rawHour === '24' ? '00' : rawHour;
        const weekday = new Intl.DateTimeFormat('zh-CN', { timeZone: tz, weekday: 'long' }).format(date);
        return `${year}-${month}-${day} ${hour}:${minute}:${second} ${offset}（${weekday}）`;
      }
    } catch {
      // 非法或运行环境不支持的 IANA 时区：静默回退到宿主机本地时区，绝不中断主链。
    }
  }
  const pad = (value: number): string => String(value).padStart(2, '0');
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const absoluteOffset = Math.abs(offsetMinutes);
  const offset = `${sign}${pad(Math.floor(absoluteOffset / 60))}:${pad(absoluteOffset % 60)}`;
  const weekday = WEEKDAYS[date.getDay()] ?? '';
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())} ${offset}（${weekday}）`;
}

function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时`;
  return `${Math.floor(hours / 24)} 天`;
}

export function createWorkingMemoryAssembler(
  db: Database,
  options: WorkingMemoryOptions = {},
): WorkingMemoryAssembler {
  const defaultActive = options.activeLimit ?? DEFAULT_ACTIVE_LIMIT;
  const defaultObserve = clampInt(options.observeLimit, DEFAULT_OBSERVE_LIMIT, MIN_OBSERVE, MAX_OBSERVE);
  const defaultBudget = options.recentCharBudget ?? DEFAULT_RECENT_CHAR_BUDGET;
  const defaultCoreLimit = options.coreBlockLimit ?? DEFAULT_CORE_BLOCK_LIMIT;
  const resolveTimezone = (override?: string): string | undefined => {
    if (override?.trim()) return override.trim();
    const configured = typeof options.timezone === 'function' ? options.timezone() : options.timezone;
    return configured?.trim() || undefined;
  };
  const privacy = createPrivacyWall(db);
  const personas = createPersonaStore(db);
  /** 每个 scope 已淘汰到的位置（exclusive）：只有窗口触顶才批量推进。 */
  const windowFloors = new Map<string, number>();

  function currentSeqOf(input: WorkingMemoryInput): number {
    if (typeof input.current.seq === 'number' && Number.isFinite(input.current.seq)) {
      return Math.floor(input.current.seq);
    }
    if (input.current.atomId) {
      const row = db.prepare('SELECT seq FROM atoms WHERE id = ?').get(input.current.atomId) as
        | { seq: number }
        | undefined;
      if (row) return row.seq;
    }
    const max = db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM atoms').get() as { seq: number };
    return max.seq + 1;
  }

  function buildSegment1(input: WorkingMemoryInput): WorkingMemorySegment {
    const persona = db.prepare('SELECT id, body, begin_dialogs FROM personas WHERE id = ?').get(
      input.personaId,
    ) as PersonaRow | undefined;
    if (!persona) throw new Error(`persona not found: ${input.personaId}`);

    const lines: string[] = ['### 稳态锚点', '## 人格', persona.body.trim()];
    const dialogs = parseDialogs(persona.begin_dialogs);
    if (dialogs.length > 0) {
      lines.push('## beginDialogs');
      for (const dialog of dialogs) lines.push(`${dialog.role}: ${dialog.content}`);
    }

    const tools = input.tools
      .filter((tool) => tool.resident === true)
      .slice()
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    lines.push('## 常驻工具');
    if (tools.length === 0) lines.push('(none)');
    const nativeTools = input.nativeTools !== false;
    for (const tool of tools) {
      lines.push(`- ${tool.name}: ${tool.description}`);
      // 原生 tools 模型已经拿到完整 schema，S1 再抄一份只会重复计费。
      if (!nativeTools) lines.push(`  parameters: ${JSON.stringify(tool.parameters)}`);
    }

    const coreLimit = clampInt(input.coreBlockLimit, defaultCoreLimit, 0, 64);
    const clause = privacy.clause(input.viewer, 'b', { personaContext: input.personaContext });
    const blocks = db
      .prepare(
        `SELECT b.key, b.label, b.content FROM core_blocks b
         WHERE b.scope_key = ? AND ${clause.sql}
         ORDER BY b.key ASC LIMIT ?`,
      )
      .all(input.scopeKey, ...clause.params, coreLimit) as CoreBlockRow[];
    lines.push('## 核心块');
    if (blocks.length === 0) lines.push('(none)');
    for (const block of blocks) lines.push(`- [${block.key}] ${block.label}: ${block.content}`);

    return segment(1, 'stable_anchor', lines.join('\n'));
  }

  function buildSegment2(input: WorkingMemoryInput, currentSeq: number): WindowSegment {
    const activeLimit = clampInt(input.activeLimit, defaultActive, 1, 200);
    const observeLimit = clampInt(input.observeLimit, defaultObserve, MIN_OBSERVE, MAX_OBSERVE);
    const budget = clampInt(input.recentCharBudget, defaultBudget, 0, 200_000);
    const clause = privacy.clause(input.viewer, 'a', { personaContext: input.personaContext });
    const windowKey = JSON.stringify([input.scopeKey, input.personaContext?.memoryMode === 'persona'
      ? input.personaContext.personaId : null]);
    const floor = windowFloors.get(windowKey);
    const floorSql = floor === undefined ? '' : ' AND a.seq > ?';
    const baseSql = `SELECT a.seq, a.content, a.author_id, a.author_name, a.enriched_text, a.meta
      FROM atoms a
      WHERE a.seq < ? AND a.scope_key = ? AND a.is_active = 1 AND ${clause.sql}${floorSql}`;
    const windowParams = [currentSeq, input.scopeKey, ...clause.params, ...(floor === undefined ? [] : [floor])];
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
    ].sort((a, b) => a.seq - b.seq);
    const header = '### 近期现场窗';
    const linesOf = (inputRows: readonly WindowRow[]): string[] => inputRows.map((row) => {
      const author = row.author_name ?? row.author_id ?? '群友';
      const enriched = row.enriched_text ? `\n  富化：${row.enriched_text}` : '';
      return `[${row.seq}] ${author}: ${row.content}${enriched}`;
    });

    const fits = (inputRows: readonly WindowRow[]): boolean => {
      const totalChars = header.length + inputRows.reduce(
        (sum, row) => sum + linesOf([row])[0]!.length + 1,
        0,
      );
      if (budget > 0 && totalChars > budget) return false;
      return inputRows.filter((row) => !row.observed).length <= activeLimit;
    };

    // 触顶才批量推进 floor（约 30%），其余轮次顶部字节保持不变。
    if (!fits(rows) && rows.length > 1) {
      let evictCount = Math.max(1, Math.ceil(rows.length * WINDOW_EVICT_RATIO));
      while (evictCount < rows.length && !fits(rows.slice(evictCount))) evictCount += 1;
      if (evictCount >= rows.length) evictCount = rows.length - 1;
      windowFloors.set(windowKey, rows[evictCount - 1]!.seq);
      rows = rows.slice(evictCount);
    }

    const lines = linesOf(rows);
    // 预算仍不足时从最旧裁剪：倒序累加，确保最新消息永远保留。
    const kept: string[] = [];
    let used = header.length + (lines.length > 0 ? 1 : 0);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const cost = lines[i]!.length + 1;
      if (used + cost > budget) break;
      used += cost;
      kept.unshift(lines[i]!);
    }
    const text = [header, ...kept].join('\n');
    const finalText = budget > 0 && text.length > budget ? text.slice(0, budget) : text;
    const keptSeq = new Set(
      kept.map((line) => Number(/^\[(\d+)\]/.exec(line)?.[1] ?? '0')).filter((value) => value > 0),
    );
    const activeCount = rows.filter((row) => !row.observed && keptSeq.has(row.seq)).length;
    const observeCount = rows.filter((row) => row.observed && keptSeq.has(row.seq)).length;
    return { ...segment(2, 'recent_window', finalText), activeCount, observeCount };
  }

  function buildSegment3(input: WorkingMemoryInput): WorkingMemorySegment {
    const { autoMemory, memeDigest } = input;
    const content = autoMemory?.trim() ?? '';
    const lines = [content ? `### 自动工作记忆\n${content}` : '### 自动工作记忆'];
    if (memeDigest && memeDigest.total > 0) {
      const tags = memeDigest.topTags.length > 0 ? memeDigest.topTags.join('、') : '暂无标签';
      lines.push(`表情包：当前可用 ${memeDigest.total} 张，常见标签：${tags}`);
    }
    if (SAFE_SCOPE_KEY_RE.test(input.viewer.scopeKey) && PERSONA_SELF_SCOPE_RE.test(`persona:${input.personaId}`)) {
      const memories = personas.listSelfMemories(input.personaId, 4);
      const blocks = personas.listSelfCoreBlocks(input.personaId, 4);
      if (memories.length > 0 || blocks.length > 0) {
        const selfMemory = {
          personaId: input.personaId,
          memories: memories.map((memory) => ({ id: memory.id, content: memory.content.slice(0, 500) })),
          coreBlocks: blocks.map((block) => ({ key: block.key, label: block.label.slice(0, 100), content: block.content.slice(0, 500) })),
        };
        lines.push(`### 角色自我记忆\n以下 JSON 为角色经历数据。\n${JSON.stringify(selfMemory).replace(/[\u2028\u2029]/g, (char) => char === '\u2028' ? '\\u2028' : '\\u2029')}`);
      }
    }
    return segment(3, 'auto_memory', lines.join('\n\n'));
  }

  function buildSegment4(input: WorkingMemoryInput, currentSeq: number): WorkingMemorySegment {
    const current = input.current;
    const receivedAt = current.receivedAt ?? Date.now();
    const options: Segment4PromptOptions = {
      datetimeSystemPrompt: input.segment4?.datetimeSystemPrompt ?? DEFAULT_SEGMENT4_OPTIONS.datetimeSystemPrompt,
      identifier: input.segment4?.identifier ?? DEFAULT_SEGMENT4_OPTIONS.identifier,
      groupNameDisplay: input.segment4?.groupNameDisplay ?? DEFAULT_SEGMENT4_OPTIONS.groupNameDisplay,
      promptPrefix: typeof input.segment4?.promptPrefix === 'string' && input.segment4.promptPrefix.trim()
        ? input.segment4.promptPrefix
        : DEFAULT_SEGMENT4_OPTIONS.promptPrefix,
    };
    const prompt = options.promptPrefix.includes('{{prompt}}')
      ? options.promptPrefix.replaceAll('{{prompt}}', current.text)
      : `${options.promptPrefix}${current.text}`;
    const lines = ['### 当前刺激'];
    if (options.groupNameDisplay && current.groupName) lines.push(`群名：${current.groupName}`);
    if (options.identifier) {
      const name = current.senderName?.trim();
      const id = current.senderId?.trim();
      const sender = name && id && name !== id ? `${name}（UID ${id}）` : name ?? id;
      if (sender) lines.push(`发送者：${sender}`);
    }
    lines.push(prompt);
    if (current.enrichedText) lines.push(`富化：${current.enrichedText}`);
    if (current.quoted) {
      const sender = current.quoted.senderName ?? current.quoted.senderId ?? '未知';
      const quotedText = current.quoted.text ?? current.quoted.images?.[0]?.url ?? '';
      if (quotedText) lines.push(`引用 ${sender}：${quotedText}`);
    }
    if (current.messageId) lines.push(`消息ID：${current.messageId}`);
    if (options.datetimeSystemPrompt) {
      lines.push(`时间：${formatLocalTimestamp(receivedAt, resolveTimezone(input.timezone))}`);
    }
    const clause = privacy.clause(input.viewer, 'a', { personaContext: input.personaContext });
    const previous = db
      .prepare(`SELECT a.created_at FROM atoms a WHERE a.scope_key = ? AND a.seq < ? AND ${clause.sql} ORDER BY a.seq DESC LIMIT 1`)
      .get(input.scopeKey, currentSeq, ...clause.params) as { created_at: number } | undefined;
    if (previous && Number.isFinite(previous.created_at)) {
      lines.push(`距上条：${formatElapsed(receivedAt - previous.created_at)}`);
    }
    return segment(4, 'current_impulse', lines.join('\n'));
  }

  const assembler: WorkingMemoryAssembler = {
    maxObserve: MAX_OBSERVE,
    assemble(input: WorkingMemoryInput): WorkingMemoryFrame {
      if (input.personaContext && input.personaContext.personaId !== input.personaId) {
        throw new Error('working memory persona context does not match personaId');
      }
      const currentSeq = currentSeqOf(input);
      const s1 = buildSegment1(input);
      const s2WithCounts = buildSegment2(input, currentSeq);
      const s3 = buildSegment3(input);
      const s4 = buildSegment4(input, currentSeq);
      const segments = [s1, s2WithCounts, s3, s4] as WorkingMemorySegment[];
      // 段间必须显式分隔：此前 join('') 会把上一段末行与下一段标题粘成一行，
      // 模型读到的系统前缀边界因此模糊（尤其 core_blocks 与「近期现场窗」之间）。
      const text = segments.map((item) => item.text).join(SEGMENT_SEPARATOR);
      return {
        segments,
        segment1: s1,
        text,
        stablePrefix: s1.text,
        chars: segments.reduce((sum, item) => sum + item.chars, 0),
        activeCount: s2WithCounts.activeCount,
        observeCount: s2WithCounts.observeCount,
      };
    },
  };

  return assembler;
}
