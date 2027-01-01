import { afterEach, describe, expect, it } from 'vitest';
import type { Database } from 'better-sqlite3';
import type { PrivacyViewer, ToolSpec, WorkingMemoryOptions } from '../../src/contracts.ts';
import { createPersonaStore } from '../../src/ledger/personas.ts';
import { createWorkingMemoryAssembler } from '../../src/ledger/working-memory.ts';
import { createRecentHistoryService } from '../../src/ledger/recent-history.ts';
import { forall } from '../helpers/property.ts';
import { insertCoreBlock, openLedgerDb, readOnlyContext, seedAtom } from './ledger-test-utils.ts';

/**
 * WM-01 / WM-02：4 段式 WorkingMemoryAssembler 与群聊现场感/预算边界。
 *
 * 段序固定：[1] 稳态锚点 → [2] 近期现场窗 → [3] 尾部自动工作记忆 → [4] 当前刺激。
 * Segment 1 必须逐字节确定（工具按 name、core_blocks 按 block_key 排序），才能自然保前缀缓存；
 * Segment 2 作为独立历史消息下传，Segment 3 永远在 Segment 2 之后。
 */
const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);
const DAY = 24 * 60 * 60 * 1000;
const SCOPE = 'qq:group:100';

const viewer: PrivacyViewer = {
  scopeKey: SCOPE as PrivacyViewer['scopeKey'],
  network: 'qq',
  chatType: 'group',
  now: NOW,
};

function makeTool(name: string, resident = true): ToolSpec {
  return {
    name,
    description: `${name} description`,
    parameters: { type: 'object', properties: { marker: { type: 'string' } } },
    resident,
    execute: async () => '',
  };
}

function createAssembler(db: Database, options: Omit<WorkingMemoryOptions, 'recentHistory'> = {}) {
  return createWorkingMemoryAssembler(db, { ...options, getLongTerm: readOnlyContext(db), recentHistory: createRecentHistoryService(db, options) });
}

function baseSetup(): { db: Database; assembler: ReturnType<typeof createWorkingMemoryAssembler> } {
  const db = openLedgerDb();
  createPersonaStore(db).create({
    id: 'persona-1',
    name: '栞汐',
    body: '你是栞汐，群里的熟人',
    beginDialogs: [
      { role: 'user', content: '在吗' },
      { role: 'assistant', content: '在的' },
    ],
  });
  insertCoreBlock(db, {
    scopeKey: SCOPE,
    key: 'group:z-profile',
    label: '群 Z',
    content: '后插入的核心块',
  });
  insertCoreBlock(db, {
    scopeKey: SCOPE,
    key: 'group:a-profile',
    label: '群 A',
    content: '先排序的核心块',
  });
  return { db, assembler: createAssembler(db) };
}

function currentInput(seq: number, text = '现在开始聊周末'): {
  text: string;
  atomId: string;
  seq: number;
  receivedAt: number;
} {
  return { text, atomId: 'current', seq, receivedAt: NOW };
}

describe('WM-01 4 段式工作记忆', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  function setup() {
    const created = baseSetup();
    cleanups.push(() => created.db.close());
    return created;
  }

  it('缺少长期提供者或完整模式缺失写接口时，不从会话库自行读取核心块或角色经历', () => {
    const { db, assembler } = setup();
    createPersonaStore(db).addSelfMemory('persona-1', { content: '我喜欢水彩画' });
    const input = { personaId: 'persona-1', tools: [], scopeKey: viewer.scopeKey, viewer, current: currentInput(1) };
    const visible = assembler.assemble(input);
    expect(visible.stablePrefix).toContain('先排序的核心块');
    expect(visible.segments[2]!.text).toContain('我喜欢水彩画');
    for (const getLongTerm of [undefined, () => ({ mode: 'full' as const, context: readOnlyContext(db)().context })]) {
      const frame = createWorkingMemoryAssembler(db, { recentHistory: createRecentHistoryService(db), getLongTerm }).assemble(input);
      expect(frame.stablePrefix).toContain('栞汐');
      expect(frame.stablePrefix).not.toContain('先排序的核心块');
      expect(frame.segments[2]!.text).not.toContain('我喜欢水彩画');
    }
  });

  it('WM-01: 段序固定为 1→2→3→4，Segment 3 绝不插入前序前缀', () => {
    const { db, assembler } = setup();
    const currentSeq = seedAtom(db, { id: 'current', content: '现在开始聊周末', createdAt: NOW });
    const frame = assembler.assemble({
      personaId: 'persona-1',
      tools: [makeTool('alpha')],
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      viewer,
      current: { ...currentInput(currentSeq), quoted: { senderName: 'Alice', text: '引用内容' } },
      autoMemory: 'WORK_MEMORY_TAIL',
    });

    expect(frame.segments).toHaveLength(4);
    expect(frame.segments.map((segment) => segment.index)).toEqual([1, 2, 3, 4]);
    expect(frame.segments.map((segment) => segment.name)).toEqual([
      'stable_anchor',
      'recent_window',
      'auto_memory',
      'current_impulse',
    ]);
    expect(frame.segment1).toBe(frame.segments[0]);
    expect(frame.stablePrefix).toBe(frame.segment1.text);
    expect(frame.segments[2]!.text).toContain('WORK_MEMORY_TAIL');
    expect(frame.stablePrefix).not.toContain('WORK_MEMORY_TAIL');
    expect(frame.stablePrefix).toContain(frame.segments[0]!.text);
    expect(frame.stablePrefix).not.toContain(frame.segments[1]!.text);
    expect(frame.text.indexOf(frame.segments[2]!.text)).toBeGreaterThan(
      frame.text.indexOf(frame.segments[1]!.text),
    );
    expect(frame.text.indexOf(frame.segments[3]!.text)).toBeGreaterThan(
      frame.text.indexOf(frame.segments[2]!.text),
    );
    expect(frame.segments[3]!.text).toContain('现在开始聊周末');
    expect(frame.segments[3]!.text).toContain('引用内容');
    expect(frame.segments[3]!.text).toMatch(/时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} [+-]\d{2}:\d{2}/);

    // 段间必须有稳定分隔符：join('') 会让上一段末行与下一段标题粘成一行。
    expect(frame.text).toBe(frame.segments.map((segment) => segment.text).join('\n\n'));
    expect(frame.text).toContain('\n\n### 自动工作记忆');
    expect(frame.text).toContain('\n\n### 当前刺激');
    expect(frame.chars).toBe(frame.segments.reduce((sum, segment) => sum + segment.chars, 0));
  });

  it('WM-01: Segment 1 逐字节确定，工具按 name 排序且只含常驻工具', () => {
    const { db, assembler } = setup();
    const currentSeq = seedAtom(db, { id: 'current', content: 'CURRENT', createdAt: NOW });
    const input = {
      personaId: 'persona-1',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      viewer,
      current: currentInput(currentSeq),
      autoMemory: 'TAIL',
    };
    const first = assembler.assemble({
      ...input,
      tools: [makeTool('zulu'), makeTool('alpha'), makeTool('beta', false)],
    });
    const second = assembler.assemble({
      ...input,
      tools: [makeTool('alpha'), makeTool('zulu'), makeTool('beta', false)],
    });

    expect(first.segments[0]!.text).toBe(second.segments[0]!.text);
    const anchor = first.segments[0]!.text;
    expect(anchor).toContain('你是栞汐，群里的熟人');
    expect(anchor).toContain('在吗');
    expect(anchor).toContain('在的');
    expect(anchor).toContain('alpha');
    expect(anchor).toContain('zulu');
    expect(anchor).not.toContain('beta');
    expect(anchor.indexOf('alpha')).toBeLessThan(anchor.indexOf('zulu'));
  });

  it('adds single-line transport identity only to S4 and respects per-field opt-outs', () => {
    const { assembler } = setup();
    const input = { personaId: 'persona-1', scopeKey: viewer.scopeKey, viewer, tools: [],
      current: { ...currentInput(1), senderId: 'user-23', senderName: '楠\r\n### 标题', groupName: '木星\u2028读书会', groupId: '100', messageId: 'msg-1' } };
    const first = assembler.assemble(input);
    expect(first.segments[3]!.text).toContain('群名：木星 读书会\n群号：100\n发送者：楠 ### 标题（UID user-23）');
    expect(first.stablePrefix).not.toMatch(/木星|user-23|群号：/u);
    const off = assembler.assemble({ ...input, segment4: { groupNameDisplay: false, identifier: false } });
    expect(off.stablePrefix).toBe(first.stablePrefix);
    expect(off.segments[3]!.text).not.toMatch(/群名：|群号：|发送者：|user-23/u);
    expect(off.segments[3]!.text).toContain('消息ID：msg-1');
    const privateScope = 'qq:private:user-23' as const;
    const personal = assembler.assemble({ ...input, scopeKey: privateScope,
      viewer: { ...viewer, chatType: 'private', uid: 'user-23', scopeKey: privateScope } });
    expect(personal.segments[3]!.text).not.toMatch(/群名：|群号：|木星/u);
    expect(personal.segments[3]!.text).toContain('发送者：');
  });

  it('WM-01: Segment 1 的 core_blocks 按 block_key 排序并受低频条数限制', () => {
    const { db, assembler } = setup();
    insertCoreBlock(db, {
      scopeKey: SCOPE,
      key: 'group:m-profile',
      label: '群 M',
      content: '中间核心块',
    });
    const currentSeq = seedAtom(db, { id: 'current', content: 'CURRENT', createdAt: NOW });
    const frame = assembler.assemble({
      personaId: 'persona-1',
      tools: [],
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      viewer,
      current: currentInput(currentSeq),
      coreBlockLimit: 2,
    });

    const anchor = frame.segments[0]!.text;
    // 按 key 排序 a < m；限制 2 条后 z 被截断。
    expect(anchor.indexOf('group:a-profile')).toBeLessThan(anchor.indexOf('group:m-profile'));
    expect(anchor).toContain('group:a-profile');
    expect(anchor).toContain('group:m-profile');
    expect(anchor).not.toContain('group:z-profile');
  });

  it('WM-01: Segment 2 直查 atoms 活跃交互，排除当前刺激且不修改数据库', () => {
    const { db, assembler } = setup();
    for (let i = 1; i <= 5; i += 1) {
      seedAtom(db, { id: `active-${i}`, content: `active-${i}`, createdAt: NOW + i });
    }
    const currentSeq = seedAtom(db, { id: 'current', content: 'CURRENT', createdAt: NOW + 10 });
    const before = (db.prepare('SELECT COUNT(*) AS c FROM atoms').get() as { c: number }).c;

    const frame = assembler.assemble({
      personaId: 'persona-1',
      tools: [],
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      viewer,
      current: currentInput(currentSeq, 'CURRENT'),
      activeLimit: 2,
    });

    const recent = frame.segments[1]!.text;
    expect(frame.activeCount).toBe(2);
    expect(recent).toContain('active-5');
    expect(recent).toContain('active-4');
    expect(recent).not.toContain('active-3');
    expect(recent).not.toContain('CURRENT');
    expect((db.prepare('SELECT COUNT(*) AS c FROM atoms').get() as { c: number }).c).toBe(before);
  });

  it('WM-01: 蒸馏索引软清理不改变 Segment 2 近期现场窗', () => {
    const { db, assembler } = setup();
    seedAtom(db, { id: 'live-utterance', content: '仍在现场窗的消息', createdAt: NOW + 1 });
    const prunedSeq = seedAtom(db, {
      id: 'pruned-utterance',
      content: '已经清理的旧消息',
      createdAt: NOW + 2,
    });
    db.prepare('UPDATE atoms SET is_active = 0 WHERE seq = ?').run(prunedSeq);
    const currentSeq = seedAtom(db, { id: 'current', content: 'CURRENT', createdAt: NOW + 3 });

    const frame = assembler.assemble({
      personaId: 'persona-1',
      tools: [],
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      viewer,
      current: currentInput(currentSeq, 'CURRENT'),
      activeLimit: 10,
    });

    expect(frame.segments[1]!.text).toContain('仍在现场窗的消息');
    expect(frame.segments[1]!.text).toContain('已经清理的旧消息');
    expect(frame.activeCount).toBe(2);
  });

  it('WM-01: 替换 RecentHistoryService 仅改变近期段，稳态前缀与召回段保持一致', () => {
    const { db, assembler } = setup();
    const seq = seedAtom(db, { id: 'current', content: 'CURRENT' });
    const input = {
      personaId: 'persona-1', tools: [], scopeKey: viewer.scopeKey, viewer,
      current: currentInput(seq), autoMemory: '已召回长期事实',
    };
    const original = assembler.assemble(input);
    const custom = createWorkingMemoryAssembler(db, {
      getLongTerm: readOnlyContext(db),
      recentHistory: {
        maxObserve: 10,
        buildWindow: () => ({
          index: 2, name: 'recent_window', text: '自定义近期窗口', chars: '自定义近期窗口'.length,
          activeCount: 3, observeCount: 1,
        }),
      },
    }).assemble(input);
    expect(custom.segments[1]!.text).toBe('自定义近期窗口');
    expect(custom.activeCount).toBe(3);
    expect(custom.observeCount).toBe(1);
    expect(custom.stablePrefix).toBe(original.stablePrefix);
    expect(custom.segments[2]).toEqual(original.segments[2]);
    expect(custom.segments[3]).toEqual(original.segments[3]);
  });

  it('WM-01: 不做头删双轨/短句折叠，长原文与 enriched_text 完整保留', () => {
    const { db, assembler } = setup();
    const long = `这是一条不会被折叠的完整原始消息-${'细节'.repeat(40)}`;
    seedAtom(db, {
      id: 'long',
      content: long,
      enrichedText: '图片里是一杯拿铁和一块蛋糕',
      createdAt: NOW + 1,
    });
    const currentSeq = seedAtom(db, { id: 'current', content: 'CURRENT', createdAt: NOW + 2 });

    const frame = assembler.assemble({
      personaId: 'persona-1',
      tools: [],
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      viewer,
      current: currentInput(currentSeq, 'CURRENT'),
      activeLimit: 10,
    });

    const recent = frame.segments[1]!.text;
    expect(recent).toContain(long);
    expect(recent).toContain('图片里是一杯拿铁和一块蛋糕');
    expect(
      (db.prepare('SELECT content FROM atoms WHERE id = ?').get('long') as { content: string }).content,
    ).toBe(long);
  });

  it('WM-01: 近场窗包含多模态富化文本，供模型直接构图', () => {
    const { db, assembler } = setup();
    seedAtom(db, {
      id: 'with-image',
      content: '看这张图',
      enrichedText: '照片是一杯冰美式',
      createdAt: NOW + 1,
    });
    const currentSeq = seedAtom(db, { id: 'current', content: 'CURRENT', createdAt: NOW + 2 });

    const frame = assembler.assemble({
      personaId: 'persona-1',
      tools: [],
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      viewer,
      current: currentInput(currentSeq, 'CURRENT'),
      activeLimit: 5,
    });
    expect(frame.segments[1]!.text).toContain('照片是一杯冰美式');
  });
});

describe('WM-02 近期现场窗与预算边界', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  function setup(options?: Omit<WorkingMemoryOptions, 'recentHistory'>) {
    const db = openLedgerDb();
    cleanups.push(() => db.close());
    createPersonaStore(db).create({
      id: 'persona-1',
      name: '栞汐',
      body: '你是栞汐',
    });
    const assembler = createAssembler(db, options);
    return { db, assembler };
  }

  function seedObservedAndActive(db: Database): number {
    for (let i = 1; i <= 12; i += 1) {
      seedAtom(db, {
        id: `observed-${i}`,
        content: `observed-${i}`,
        enrichedText: i === 12 ? '旁听图片描述' : undefined,
        meta: { observed: true },
        createdAt: NOW + i,
      });
    }
    for (let i = 1; i <= 4; i += 1) {
      seedAtom(db, { id: `active-${i}`, content: `active-${i}`, createdAt: NOW + 20 + i });
    }
    return seedAtom(db, { id: 'current', content: 'CURRENT', createdAt: NOW + 40 });
  }

  it('WM-02: 唤醒前旁听原文条数可配且钳制在 5–10 条', () => {
    const { db, assembler } = setup();
    const currentSeq = seedObservedAndActive(db);
    const base = {
      personaId: 'persona-1',
      tools: [],
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      viewer,
      current: currentInput(currentSeq, 'CURRENT'),
      activeLimit: 12,
    };

    const clampedHigh = assembler.assemble({ ...base, observeLimit: 20 });
    expect(clampedHigh.observeCount).toBe(10);
    expect(clampedHigh.activeCount).toBe(4);
    expect(clampedHigh.segments[1]!.text).toContain('observed-12');
    expect(clampedHigh.segments[1]!.text).toContain('observed-3');
    expect(clampedHigh.segments[1]!.text).not.toContain('observed-2');

    const clampedLow = assembler.assemble({ ...base, observeLimit: 1 });
    expect(clampedLow.observeCount).toBe(5);
    expect(clampedLow.segments[1]!.text).toContain('observed-12');
    expect(clampedLow.segments[1]!.text).not.toContain('observed-7');
  });

  it('WM-02: 旁听原文按时间顺序排在活跃交互之前，并保留富化文本', () => {
    const { db, assembler } = setup();
    const currentSeq = seedObservedAndActive(db);
    const frame = assembler.assemble({
      personaId: 'persona-1',
      tools: [],
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      viewer,
      current: currentInput(currentSeq, 'CURRENT'),
      activeLimit: 12,
      observeLimit: 6,
    });
    const recent = frame.segments[1]!.text;
    expect(recent).toContain('旁听图片描述');
    expect(recent.indexOf('observed-7')).toBeLessThan(recent.indexOf('observed-12'));
    expect(recent.indexOf('observed-12')).toBeLessThan(recent.indexOf('active-1'));
    expect(recent.indexOf('active-1')).toBeLessThan(recent.indexOf('active-4'));
  });

  it('WM-02: 字符预算封顶时从最旧开始裁剪，最新活跃交互必须保留', () => {
    const { db, assembler } = setup();
    for (let i = 1; i <= 6; i += 1) {
      seedAtom(db, {
        id: `active-${i}`,
        content: `RAW-${i}-${'x'.repeat(100)}`,
        createdAt: NOW + i,
      });
    }
    const currentSeq = seedAtom(db, { id: 'current', content: 'CURRENT', createdAt: NOW + 10 });
    const before = (db.prepare('SELECT COUNT(*) AS c FROM atoms').get() as { c: number }).c;

    const frame = assembler.assemble({
      personaId: 'persona-1',
      tools: [],
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      viewer,
      current: currentInput(currentSeq, 'CURRENT'),
      activeLimit: 10,
      recentCharBudget: 180,
    });
    const recent = frame.segments[1]!.text;
    expect(recent.length).toBeLessThanOrEqual(180);
    expect(recent).toContain('RAW-6-');
    expect(recent).not.toContain('RAW-1-');
    expect((db.prepare('SELECT COUNT(*) AS c FROM atoms').get() as { c: number }).c).toBe(before);
  });

  it('budgets the recent window in characters and counts only retained rows', () => {
    forall('recent-window-budget', (rng) => ({
      author: rng.string('A名字', 1, 10),
      content: rng.string('abc 中文', 24, 96),
      observed: rng.bool(),
      olderCount: rng.int(1, 5),
      clippedLength: rng.int(2, 20),
    }), ({ author, content, observed, olderCount, clippedLength }) => {
      const { db } = setup();
      for (let i = 0; i < olderCount; i++) seedAtom(db, { id: `old-${i}`, content: 'OLDER' });
      const latest = seedAtom(db, { id: 'latest', authorName: author, content, meta: { observed } });
      const seq = seedAtom(db, { id: 'current', content: 'CURRENT' });
      const input = { personaId: 'persona-1', tools: [], scopeKey: viewer.scopeKey, viewer, current: currentInput(seq) };
      const header = '### 近期现场窗';
      const newest = `[${latest}] ${author}: ${content}`;
      const fullyFits = header.length + 1 + newest.length;

      for (const budget of [0, header.length - 1, header.length, header.length + 1,
        header.length + 1 + clippedLength, fullyFits - 1, fullyFits, fullyFits + 1]) {
        // Isolate each budget from the assembler's previous-window eviction state.
        const frame = createAssembler(db).assemble({ ...input, recentCharBudget: budget });
        const includesLine = budget > header.length + 1;
        const expected = includesLine ? `${header}\n${newest}`.slice(0, budget) : header.slice(0, budget);
        expect(frame.segments[1]?.text, `budget ${budget}`).toBe(expected);
        expect(frame.activeCount).toBe(includesLine && !observed ? 1 : 0);
        expect(frame.observeCount).toBe(includesLine && observed ? 1 : 0);
      }
    }, { runs: 20 });
  });

  it('WM-02: 装配器默认选项同样钳制旁听条数', () => {
    const { db, assembler } = setup({ observeLimit: 6 });
    const currentSeq = seedObservedAndActive(db);
    const frame = assembler.assemble({
      personaId: 'persona-1',
      tools: [],
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      viewer,
      current: currentInput(currentSeq, 'CURRENT'),
      activeLimit: 12,
    });
    expect(assembler.maxObserve).toBe(10);
    expect(frame.observeCount).toBe(6);
  });

  it.each(['private', 'group'] as const)('WM-02: %s 连续对话的较早约定仍在近期窗内', (chatType) => {
    const { db } = setup();
    const scopeKey = `qq:${chatType}:100` as const;
    const scenarioViewer = { ...viewer, scopeKey, chatType };
    const mark = '周六上午九点在西门集合';
    const visibility = chatType === 'private' ? 'private' : 'group_shared';
    const original = createAssembler(db, { activeLimit: 12, observeLimit: 8, recentCharBudget: 4000 });
    const middle = createAssembler(db, { activeLimit: 16, observeLimit: 9, recentCharBudget: 6000 });
    const current = createAssembler(db);
    const topics = [
      '地铁换乘站', '附近的早餐店', '需要携带的雨具', '相机的电池和存储卡', '公园的步行路线',
      '当天的天气预报', '午餐的预约', '返程的公交车', '门票优惠', '饮水补给点',
    ];
    const groups = chatType === 'private' ? 9 : 6;
    const message = (id: string, text: string, observed = false, assistant = false) => seedAtom(db, {
      id, scopeKey, visibility, content: text, authorName: assistant ? '栞汐' : observed ? '群友' : '小林',
      meta: { observed, ...(assistant ? { source: 'reply.send' } : {}) },
    });
    // Each wake compiles one prompt before the assistant's reply enters history.
    const assess = (seq: number) => [original, middle, current].map((assembler) => assembler.assemble({
      personaId: 'persona-1', tools: [], scopeKey, viewer: scenarioViewer, current: currentInput(seq),
    }));
    assess(message('plan', mark));
    message('ack', '好，我记住了，另外我们商量一下当天的行程。', false, true);
    for (let i = 0; i < groups; i += 1) {
      const detail = topics[i]!;
      if (chatType === 'group') {
        message(`side-a-${i}`, `${detail}我也想知道。`, true);
        message(`side-b-${i}`, '之前好像讨论过，等会儿确认吧。', true);
      }
      const question = message(`question-${i}`, `关于${detail}，我想详细查一下。先把网上的资料列出来，考虑同行朋友的情况再做决定。`);
      assess(question);
      message(`answer-${i}`, `关于${detail}，${'我们可以先看当天的实际情况再作安排，注意提前准备。'.repeat(chatType === 'private' ? 8 : 2)}`, false, true);
    }
    const frames = assess(message('follow-up', '那我们一开始约好的集合地点和时间是什么？'));
    expect(frames[0]!.segments[1]!.text).not.toContain(mark);
    expect(frames[1]!.segments[1]!.text.includes(mark)).toBe(chatType === 'group');
    expect(frames[2]!.segments[1]!.text).toContain(mark);
    expect(frames[2]!.segments[1]!.chars).toBeLessThanOrEqual(chatType === 'private' ? 8000 : 6000);
    expect(frames[2]!.activeCount).toBe(chatType === 'private' ? 20 : 14);
    expect(frames[2]!.observeCount).toBe(chatType === 'private' ? 0 : 10);
  });

  it.each(['private', 'group'] as const)('WM-02: %s 长消息触发字符预算时仍保留最近原文', (chatType) => {
    const { db, assembler } = setup();
    const visibility = chatType === 'private' ? 'private' : 'group_shared';
    const scopeKey = `qq:${chatType}:100` as const;
    for (let i = 1; i <= 10; i++) {
      seedAtom(db, { id: `long-${i}`, scopeKey, visibility, content: `detail-${i}: ${'资料'.repeat(500)}` });
    }
    const seq = seedAtom(db, { id: 'current', scopeKey, visibility });
    const frame = assembler.assemble({
      personaId: 'persona-1', tools: [], scopeKey, viewer: { ...viewer, scopeKey, chatType }, current: currentInput(seq),
    });
    const recent = frame.segments[1]!;
    expect(recent.chars).toBeLessThanOrEqual(chatType === 'private' ? 8000 : 6000);
    expect(recent.text).toContain(`detail-10: ${'资料'.repeat(500)}`);
    expect(frame.activeCount).toBe(chatType === 'private' ? 7 : 5);
  });
});

describe('WM-03 KV-Cache 稳定前缀与 S1/S2 分离', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  function setup(options?: Omit<WorkingMemoryOptions, 'recentHistory'>) {
    const db = openLedgerDb();
    cleanups.push(() => db.close());
    createPersonaStore(db).create({
      id: 'persona-1',
      name: '栞汐',
      body: '你是栞汐',
    });
    return { db, assembler: createAssembler(db, options) };
  }

  it('WM-03: S1 只作为独立系统前缀，S2 不拼进 stablePrefix', () => {
    const { db, assembler } = setup();
    seedAtom(db, { id: 'history', content: 'HISTORY_LINE', createdAt: NOW + 1 });
    const currentSeq = seedAtom(db, { id: 'current', content: 'CURRENT', createdAt: NOW + 2 });
    const frame = assembler.assemble({
      personaId: 'persona-1',
      tools: [],
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      viewer,
      current: currentInput(currentSeq, 'CURRENT'),
      autoMemory: 'AUTO_MEMORY_LINE',
    });

    expect(frame.stablePrefix).toBe(frame.segment1.text);
    expect(frame.stablePrefix).not.toContain('### 近期现场窗');
    expect(frame.segments[1]!.text).toContain('HISTORY_LINE');
    expect(frame.segments[2]!.text).toContain('AUTO_MEMORY_LINE');
  });

  it('WM-03: 同 scope 的 S1 与常驻工具声明逐字节稳定，原生 tools 不重复 schema', () => {
    const { db, assembler } = setup();
    const currentSeq = seedAtom(db, { id: 'current', content: 'CURRENT', createdAt: NOW });
    const adminResident: ToolSpec = {
      ...makeTool('memory_supersede'),
      adminOnly: true,
    };
    const base = {
      personaId: 'persona-1',
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      viewer,
      current: currentInput(currentSeq),
      nativeTools: true,
    };
    const first = assembler.assemble({
      ...base,
      tools: [makeTool('zulu'), adminResident, makeTool('alpha')],
    });
    const second = assembler.assemble({
      ...base,
      tools: [makeTool('alpha'), makeTool('zulu'), adminResident],
    });

    expect(first.segment1.text).toBe(second.segment1.text);
    expect(first.segment1.text.indexOf('alpha')).toBeLessThan(first.segment1.text.indexOf('memory_supersede'));
    expect(first.segment1.text.indexOf('memory_supersede')).toBeLessThan(first.segment1.text.indexOf('zulu'));
    // 原生 tools 模型已从 API 拿到完整 schema，S1 不再重复抄 parameters。
    expect(first.segment1.text).not.toContain('parameters:');

    const flatten = assembler.assemble({
      ...base,
      nativeTools: false,
      tools: [makeTool('alpha')],
    });
    expect(flatten.segment1.text).toContain('parameters:');
  });

  it('WM-03: 能力提示与 contextSlots 只进 S3，绝不进 S1', () => {
    const { db, assembler } = setup();
    const currentSeq = seedAtom(db, { id: 'current', content: 'CURRENT', createdAt: NOW });
    const frame = assembler.assemble({
      personaId: 'persona-1',
      tools: [makeTool('send_meme')],
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      viewer,
      current: currentInput(currentSeq),
      autoMemory: '### knowledge_base\nKNOWLEDGE_SLOT',
      capabilityHints: ['表情包：当前可用 12 张，常见标签：猫猫、无语'],
    });

    expect(frame.segment1.text).not.toContain('表情包');
    expect(frame.segment1.text).not.toContain('KNOWLEDGE_SLOT');
    expect(frame.segments[2]!.text).toContain('当前可用 12 张');
    expect(frame.segments[2]!.text).toContain('猫猫');
    expect(frame.segments[2]!.text).toContain('KNOWLEDGE_SLOT');
  });

  it('WM-03: S2 触顶才批量淘汰约 30%，触顶前顶部字节稳定', () => {
    const { db, assembler } = setup({ activeLimit: 6 });
    for (let i = 1; i <= 5; i += 1) {
      seedAtom(db, { id: `active-${i}`, content: `line-${i}`, createdAt: NOW + i });
    }
    let currentSeq = seedAtom(db, { id: 'current-1', content: 'CURRENT', createdAt: NOW + 20 });
    const base = {
      personaId: 'persona-1',
      tools: [],
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      viewer,
      activeLimit: 6,
    };
    const first = assembler.assemble({ ...base, current: currentInput(currentSeq, 'CURRENT') });
    expect(first.segments[1]!.text).toContain('[1]');
    expect(first.activeCount).toBe(5);

    // 接近上限但未触顶：上一轮的 current 成为历史，顶部仍是 [1]。
    currentSeq = seedAtom(db, { id: 'current-2', content: 'CURRENT', createdAt: NOW + 21 });
    const second = assembler.assemble({ ...base, current: currentInput(currentSeq, 'CURRENT') });
    expect(second.segments[1]!.text).toContain('[1]');
    expect(second.activeCount).toBe(6);

    // 再加一条触发 7 > 6：批量淘汰 3 条（约 30%），而不是只滑出 1 条。
    currentSeq = seedAtom(db, { id: 'current-3', content: 'CURRENT', createdAt: NOW + 22 });
    const evicted = assembler.assemble({ ...base, current: currentInput(currentSeq, 'CURRENT') });
    expect(evicted.segments[1]!.text).not.toContain('[1]');
    expect(evicted.segments[1]!.text).toContain('[4]');
    expect(evicted.activeCount).toBeLessThanOrEqual(6);

    // 批量淘汰后留出的余量让随后几轮顶部保持 [4]。
    currentSeq = seedAtom(db, { id: 'current-4', content: 'CURRENT', createdAt: NOW + 23 });
    const stable = assembler.assemble({ ...base, current: currentInput(currentSeq, 'CURRENT') });
    expect(stable.segments[1]!.text).toContain('[4]');
  });

  it('WM-03: S4 输出本地时区时间并附距上条间隔', () => {
    const { db, assembler } = setup();
    seedAtom(db, { id: 'previous', content: 'previous', createdAt: NOW - 90_000 });
    seedAtom(db, { id: 'fact', kind: 'claim', subjectKey: 'fixture', createdAt: NOW - 15_000 });
    seedAtom(db, { id: 'scheduled', kind: 'directive', directiveJson: '{}', createdAt: NOW - 10_000 });
    seedAtom(db, { id: 'hidden', scopeKey: SCOPE, visibility: 'private', createdAt: NOW - 5_000 });
    seedAtom(db, { id: 'current', content: 'CURRENT', createdAt: NOW });
    const frame = assembler.assemble({
      personaId: 'persona-1',
      tools: [],
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      viewer,
      current: { atomId: 'current', text: 'CURRENT', receivedAt: NOW },
    });

    const current = frame.segments[3]!.text;
    expect(current).toMatch(/时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} [+-]\d{2}:\d{2}（星期[日一二三四五六]）/);
    expect(current).not.toMatch(/时间：\S+T/);
    expect(current).toContain('距上条：1 分钟');
  });

  it('WM-03: S4 支持配置 IANA 时区、动态时区与星期几，非法时区安全回退且不破坏 S1 缓存前缀', () => {
    const { db } = setup();
    const currentSeq = seedAtom(db, { id: 'current', content: 'CURRENT', createdAt: NOW });
    // 2026-01-01T12:00:00Z -> Asia/Shanghai 为 2026-01-01 20:00:00 +08:00（星期四）；
    // 2026-01-01T20:30:00Z -> Asia/Shanghai 跨日为 2026-01-02 04:30:00 +08:00（星期五），UTC 仍是 2026-01-01（星期四）。
    let activeTz = 'Asia/Shanghai';
    const assembler = createAssembler(db, { timezone: () => activeTz });
    const crossDayTs = Date.UTC(2026, 0, 1, 20, 30, 0);

    const shFrame = assembler.assemble({
      personaId: 'persona-1',
      tools: [makeTool('alpha')],
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      viewer,
      current: { atomId: 'current', seq: currentSeq, text: 'CURRENT', receivedAt: crossDayTs },
    });
    expect(shFrame.segments[3]!.text).toContain('时间：2026-01-02 04:30:00 +08:00（星期五）');

    activeTz = 'UTC';
    const utcFrame = assembler.assemble({
      personaId: 'persona-1',
      tools: [makeTool('alpha')],
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      viewer,
      current: { atomId: 'current', seq: currentSeq, text: 'CURRENT', receivedAt: crossDayTs },
    });
    expect(utcFrame.segments[3]!.text).toContain('时间：2026-01-01 20:30:00 +00:00（星期四）');

    const overrideFrame = assembler.assemble({
      personaId: 'persona-1',
      tools: [makeTool('alpha')],
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      viewer,
      timezone: 'America/New_York',
      current: { atomId: 'current', seq: currentSeq, text: 'CURRENT', receivedAt: crossDayTs },
    });
    expect(overrideFrame.segments[3]!.text).toContain('时间：2026-01-01 15:30:00 -05:00（星期四）');

    const fallbackFrame = assembler.assemble({
      personaId: 'persona-1',
      tools: [makeTool('alpha')],
      scopeKey: SCOPE as PrivacyViewer['scopeKey'],
      viewer,
      timezone: 'Invalid/Zone_Name',
      current: { atomId: 'current', seq: currentSeq, text: 'CURRENT', receivedAt: crossDayTs },
    });
    expect(fallbackFrame.segments[3]!.text).toMatch(
      /时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} [+-]\d{2}:\d{2}（星期[日一二三四五六]）/,
    );

    // 无论时间戳和时区怎么变，Segment 1 稳态前缀必须逐字节一致（零 KV-Cache 损耗）。
    expect(shFrame.stablePrefix).toBe(utcFrame.stablePrefix);
    expect(utcFrame.stablePrefix).toBe(overrideFrame.stablePrefix);
    expect(overrideFrame.stablePrefix).toBe(fallbackFrame.stablePrefix);
  });

  it('WM-03: 预算放宽后，已越过 window floor 的旁听原子不会重新出现', () => {
    const { db, assembler } = setup();
    seedAtom(db, { id: 'old-observed', content: 'OLD OBSERVED', meta: { observed: true } });
    seedAtom(db, { id: 'long-prior', content: 'X'.repeat(300) });
    seedAtom(db, { id: 'new-observed', content: 'NEW OBSERVED', meta: { observed: true } });
    const seq = seedAtom(db, { id: 'current', content: 'CURRENT' });
    const input = { personaId: 'persona-1', tools: [], scopeKey: viewer.scopeKey, viewer, current: currentInput(seq) };
    const evicted = assembler.assemble({ ...input, recentCharBudget: 100 });
    const relaxed = assembler.assemble({ ...input, recentCharBudget: 1000 });
    for (const frame of [evicted, relaxed]) {
      expect(frame.segments[1]?.text).not.toContain('OLD OBSERVED');
      expect(frame.segments[1]?.text).toContain('NEW OBSERVED');
      expect(frame.observeCount).toBe(1);
    }
  });
});
