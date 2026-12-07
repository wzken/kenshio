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
 * [2] 近期现场窗：由注入的 RecentHistoryService 选择并编译原文；
 * [3] 尾部自动工作记忆：由 Recall 产出，永远在 [2] 之后；
 * [4] 当前刺激：当前文本/富化/引用/精确时间。
 *
 * Segment 1 是唯一的系统前缀；Segment 2/3/4 按真实消息历史边界下传。
 */

const DEFAULT_CORE_BLOCK_LIMIT = 4;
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

const wmDateTimeCache = new Map<string, { main: Intl.DateTimeFormat; weekday: Intl.DateTimeFormat }>();
function getWmDateFormatters(tz: string): { main: Intl.DateTimeFormat; weekday: Intl.DateTimeFormat } {
  let pair = wmDateTimeCache.get(tz);
  if (!pair) {
    pair = {
      main: new Intl.DateTimeFormat('en-CA', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
        timeZoneName: 'longOffset',
      }),
      weekday: new Intl.DateTimeFormat('zh-CN', { timeZone: tz, weekday: 'long' }),
    };
    if (wmDateTimeCache.size >= 64) {
      const oldest = wmDateTimeCache.keys().next().value;
      if (oldest !== undefined) wmDateTimeCache.delete(oldest);
    }
    wmDateTimeCache.set(tz, pair);
  }
  return pair;
}

function formatLocalTimestamp(timestamp: number, timeZone?: string): string {
  const date = new Date(timestamp);
  const tz = timeZone?.trim();
  if (tz) {
    try {
      const { main, weekday: weekdayFmt } = getWmDateFormatters(tz);
      const parts = main.formatToParts(date);
      let year = '', month = '', day = '', rawHour = '', minute = '', second = '', tzName = '';
      for (const part of parts) {
        if (part.type === 'year') year = part.value;
        else if (part.type === 'month') month = part.value;
        else if (part.type === 'day') day = part.value;
        else if (part.type === 'hour') rawHour = part.value;
        else if (part.type === 'minute') minute = part.value;
        else if (part.type === 'second') second = part.value;
        else if (part.type === 'timeZoneName') tzName = part.value;
      }
      const offset = normalizeOffset(tzName);
      if (year && month && day && rawHour && minute && second && offset) {
        const hour = rawHour === '24' ? '00' : rawHour;
        const weekday = weekdayFmt.format(date);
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
  options: WorkingMemoryOptions,
): WorkingMemoryAssembler {
  const defaultCoreLimit = options.coreBlockLimit ?? DEFAULT_CORE_BLOCK_LIMIT;
  const resolveTimezone = (override?: string): string | undefined => {
    if (override?.trim()) return override.trim();
    const configured = typeof options.timezone === 'function' ? options.timezone() : options.timezone;
    return configured?.trim() || undefined;
  };
  const privacy = createPrivacyWall(db);
  const personas = createPersonaStore(db);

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


  function buildSegment3(input: WorkingMemoryInput) {
    const { autoMemory, memeDigest } = input;
    const content = autoMemory?.trim() ?? '';
    const lines = [content ? `### 自动工作记忆\n${content}` : '### 自动工作记忆'];
    const personaMemoryIds: string[] = [];
    if (memeDigest && memeDigest.total > 0) {
      const tags = memeDigest.topTags.length > 0 ? memeDigest.topTags.join('、') : '暂无标签';
      lines.push(`表情包：当前可用 ${memeDigest.total} 张，常见标签：${tags}`);
    }
    if (!input.skipAutomaticRecall && SAFE_SCOPE_KEY_RE.test(input.viewer.scopeKey)
      && PERSONA_SELF_SCOPE_RE.test(`persona:${input.personaId}`)) {
      const recent = personas.listSelfMemories(input.personaId, 4);
      const matches = input.matchingPersonaSelfMemories ?? [];
      const memories = [...new Map([...recent.slice(0, 1), ...matches, ...recent]
        .map((memory) => [memory.id, memory])).values()].slice(0, 4);
      const blocks = personas.listSelfCoreBlocks(input.personaId, 4);
      if (memories.length > 0 || blocks.length > 0) {
        const selfMemory = {
          personaId: input.personaId,
          memories: memories.map((memory) => ({ id: memory.id, content: memory.content.slice(0, 500) })),
          coreBlocks: blocks.map((block) => ({ key: block.key, label: block.label.slice(0, 100), content: block.content.slice(0, 500) })),
        };
        lines.push(`### 角色自我记忆\n以下 JSON 为角色经历数据。\n${JSON.stringify(selfMemory).replace(/[\u2028\u2029]/g, (char) => char === '\u2028' ? '\\u2028' : '\\u2029')}`);
        personaMemoryIds.push(...memories.map((memory) => memory.id));
      }
    }
    return { segment: segment(3, 'auto_memory', lines.join('\n\n')), personaMemoryIds };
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
      .prepare(`SELECT a.created_at FROM atoms a
        WHERE a.scope_key = ? AND a.seq < ? AND a.kind = 'utterance' AND ${clause.sql}
        ORDER BY a.seq DESC LIMIT 1`)
      .get(input.scopeKey, currentSeq, ...clause.params) as { created_at: number } | undefined;
    if (previous && Number.isFinite(previous.created_at)) {
      lines.push(`距上条：${formatElapsed(receivedAt - previous.created_at)}`);
    }
    return segment(4, 'current_impulse', lines.join('\n'));
  }

  const assembler: WorkingMemoryAssembler = {
    maxObserve: options.recentHistory.maxObserve,
    assemble(input: WorkingMemoryInput): WorkingMemoryFrame {
      if (input.personaContext && input.personaContext.personaId !== input.personaId) {
        throw new Error('working memory persona context does not match personaId');
      }
      const currentSeq = currentSeqOf(input);
      const s1 = buildSegment1(input);
      const s2WithCounts = options.recentHistory.buildWindow(input, currentSeq);
      const { segment: s3, personaMemoryIds } = buildSegment3(input);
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
        personaMemoryIds,
        chars: segments.reduce((sum, item) => sum + item.chars, 0),
        activeCount: s2WithCounts.activeCount,
        observeCount: s2WithCounts.observeCount,
      };
    },
  };

  return assembler;
}
