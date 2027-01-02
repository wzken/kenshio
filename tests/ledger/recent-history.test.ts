import { describe, expect, it, onTestFinished } from 'vitest';
import type { WorkingMemoryInput } from '../../src/contracts.ts';
import { changeMemoryTopic, hidePersonalSources } from '../../src/ledger/memory-consent.ts';
import { createPersonaStore } from '../../src/ledger/personas.ts';
import { createRecentHistoryService } from '../../src/ledger/recent-history.ts';
import { createWorkingMemoryAssembler } from '../../src/ledger/working-memory.ts';
import { openLedgerDb, seedAtom } from './ledger-test-utils.ts';

const header = '### 近期现场窗';
const review = { recentFocus: { groupReview: true } };

function setup() {
  const db = openLedgerDb();
  onTestFinished(() => { db.close(); });
  const scopeKey = 'qq:group:100';
  const input: WorkingMemoryInput = { scopeKey, viewer: { scopeKey, network: 'qq', chatType: 'group' },
    personaId: 'main', tools: [], current: { text: '继续', seq: 1000 } };
  const history = createRecentHistoryService(db);
  const read = (options: Partial<WorkingMemoryInput> = {}) => history.buildWindow({ ...input, ...options }, 1000);
  const say = (id: string, authorId = 'u', meta: Record<string, unknown> = {}) => seedAtom(db, {
    id, authorId, messageId: `m-${id}`, meta: { origin: 'inbound', ...meta },
  });
  const reply = (id: string, impulseId: string, sourceImpulseIds?: unknown) => seedAtom(db, {
    id, meta: { source: 'reply.send', impulseId, sourceImpulseIds, platformMessageId: `m-${id}` },
  });
  return { db, history, input, read, say, reply };
}

describe('S2 reply dependencies inside the authorized window', () => {
  it('evicts A2 with Q2 at three rows; keeps both at four without moving the shared floor', () => {
    const { read, say, reply } = setup();
    for (let i = 1; i <= 3; i++) {
      say(`Q${i}`);
      reply(`A${i}`, `Q${i}`);
    }
    const last = '[5] u: Q3\n[6] 助手: A3';
    expect(read({ ...review, activeLimit: 3 }).text).toBe(`${header}\n${last}`);
    expect(read({ ...review, activeLimit: 4 }).text).toBe(`${header}\n[3] u: Q2\n[4] 助手: A2\n${last}`);
    expect(read().activeCount).toBe(6);
    const compact = read({ activeLimit: 3 });
    expect(compact).toMatchObject({ text: `${header}\n${last}`, activeCount: 2 });
    expect(read({ activeLimit: 3 })).toEqual(compact);
    expect(read()).toEqual(compact);
    say('Q4');
    expect(read({ activeLimit: 3 }).text).toBe(`${compact.text}\n[7] u: Q4`);
  });

  it('checks the primary, merged users and injected follow-up independently, not by adjacency', () => {
    const { read, say, reply } = setup();
    const merged = say('merged', 'other');
    const main = say('main');
    say('side', 'third', { observed: true });
    const steer = say('steer');
    say('unanswered');
    reply('combined', 'main', ['steer', 'merged', 'steer']);
    expect(read(review).text).toContain('助手: combined');
    for (const excluded of [merged, main, steer]) {
      const view = read({ ...review, boundary: { floorSeq: 0, excludedSeqs: [excluded] } });
      expect(view.text).not.toContain('combined');
      expect(view.text).toContain('unanswered');
      expect(view.text).toContain('side');
    }
    expect(read({ recentFocus: { requester: 'u' } }).text).not.toMatch(/combined|merged/);
    expect(read({ recentFocus: { replyTo: 'm-combined' } }).text).toBe(header);
    expect(read({ ...review, activeLimit: 4 })).toMatchObject({ activeCount: 3, observeCount: 1,
      text: `${header}\n[2] u: main\n[3] third: side\n[4] u: steer\n[5] u: unanswered` });
  });

  it('does not charge an orphan against interleaved real messages or truncate a reply into a standalone fact', () => {
    const { say, reply, read, db } = setup();
    say('Q');
    seedAtom(db, { id: 'raw', authorId: 'u', enrichedText: '附件', meta: { origin: 'inbound' } });
    say('heard', 'v', { observed: true });
    reply('long'.repeat(60), 'Q');
    const expected = `${header}\n[2] u: raw\n  富化：附件\n[3] v: heard`;
    expect(read({ ...review, recentCharBudget: expected.length })).toMatchObject({
      activeCount: 1, observeCount: 1, chars: expected.length, text: expected,
    });
    const full = read(review);
    expect(read({ ...review, recentCharBudget: full.chars })).toEqual(full);
    expect(read({ ...review, recentCharBudget: full.chars - 1 }).text).toBe(expected);
  });

  it('keeps the latest original when even a single pair is too large and leaves S1 untouched', () => {
    const { db, history, input, say, reply } = setup();
    createPersonaStore(db).create({ id: input.personaId, name: '测试', body: '测试人格' });
    const assembler = createWorkingMemoryAssembler(db, { recentHistory: history });
    say('question');
    reply('answer', 'question', ['question']);
    const full = assembler.assemble(input);
    expect(full.segments[1]?.text).toContain('助手: answer');
    for (const limit of [{ activeLimit: 1 }, { recentCharBudget: full.segments[1]!.chars - 1 }]) {
      const frame = assembler.assemble({ ...input, ...limit });
      expect(frame.stablePrefix).toBe(full.stablePrefix);
      expect(frame.segments[1]?.text).toBe(`${header}\n[1] u: question`);
      expect(frame.activeCount).toBe(1);
    }
  });

  it('filters stale or malformed associations before budget calculation, without crossing threads or partitions', () => {
    const { read, say, reply, db } = setup();
    say('visible');
    say('recalled', 'u', { modelUse: 'recalled' });
    say('edited', 'u', { modelUse: 'edited' });
    say('other-thread', 'u', { threadId: 'other' });
    seedAtom(db, { id: 'hidden', authorId: 'u', personaId: 'other', meta: { origin: 'inbound' } });
    seedAtom(db, { id: 'elsewhere', authorId: 'u', scopeKey: 'qq:group:200', meta: { origin: 'inbound' } });
    for (const [index, extra] of ['recalled', 'edited', 'other-thread', 'hidden', 'elsewhere', 'unknown', 'future'].entries()) {
      reply(`invalid-${index}`, 'visible', ['visible', extra]);
    }
    for (const [index, bad] of [[], null, [1], [''], ' ["visible"]', {}].entries()) reply(`bad-${index}`, 'visible', bad);
    reply('bad-main', 'missing', ['visible']);
    const future = say('future');
    expect(read(review).text).toBe(`${header}\n[1] u: visible\n[${future}] u: future`);
    expect(read().text).not.toMatch(/invalid|bad|助手/);
  });

  it('keeps old unlinked rows only in ordinary windows and never backfills IDs beyond the query limit', () => {
    const { db, say, reply, read } = setup();
    say('old');
    for (let i = 1; i <= 10; i++) say(`entry${i}`);
    reply('late', 'old');
    seedAtom(db, { id: 'legacy', meta: { source: 'reply.send' } });
    expect(read({ ...review, activeLimit: 2 }).text).not.toMatch(/late|legacy|old/);
    expect(read({ activeLimit: 2 }).text).toBe(`${header}\n[11] u: entry10\n[13] 助手: legacy`);
  });

  it('keeps a reply to an observed input only while that exact input is still visible', () => {
    const { say, reply, read } = setup();
    say('start', 'u', { observed: true, threadId: 'room' });
    reply('ack', 'start');
    for (let i = 0; i < 5; i++) say(`heard-${i}`, 'v', { observed: true, threadId: 'room' });
    for (let i = 0; i < 60; i++) say(`traffic-${i}`, 'u', { threadId: 'other' });
    const options = { recentFocus: { threadId: 'room', groupReview: true }, activeLimit: 1 };
    const full = read({ ...options, observeLimit: 6 });
    expect(full.text).toContain('[1] u: start\n[2] 助手: ack');
    expect(full).toMatchObject({ observeCount: 6, activeCount: 1 });
    const narrow = read({ ...options, observeLimit: 5 });
    expect(narrow.text).not.toMatch(/traffic|ack|start/);
    expect(narrow).toMatchObject({ observeCount: 5, activeCount: 0 });
  });

  it('removes private replies whose inputs fail hidden-source or Unicode consent checks', () => {
    const { db, read } = setup();
    const scopeKey = 'qq:private:u';
    const room = { scopeKey, visibility: 'private' } as const;
    for (const id of ['hidden', 'ＷＯＲＫ', 'ok']) {
      seedAtom(db, { ...room, id, authorId: 'u', meta: { origin: 'inbound', sessionOnly: true } });
      seedAtom(db, { ...room, id: `reply-${id}`, content: `answer${id === 'ok' ? '1' : '2'}`,
        meta: { source: 'reply.send', impulseId: id } });
    }
    db.transaction(() => {
      changeMemoryTopic(db, scopeKey, '工作', true, 1);
      hidePersonalSources(db, scopeKey, ['hidden'], 2);
    })();
    expect(read({ scopeKey, viewer: { scopeKey, network: 'qq', chatType: 'private' } }).text)
      .toBe(`${header}\n[5] u: ok\n[6] 助手: answer1`);
  });
});
