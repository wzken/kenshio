import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectionCareKey, connectionContext, connectionFollowupDone, connectionFollowups, connectionTopic,
  explicitState, readConnectionBook, saveConnectionBook } from '../../src/ledger/connection.ts';
import { enqueueMemoryReview } from '../../src/ledger/review-queue.ts';
import { changeMemoryTopic } from '../../src/ledger/memory-consent.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { connection } from '../../src/studio/connection.ts';
import type { StudioApiRequest } from '../../src/studio/types.ts';
import type { ConnectionData } from '../../web/src/views/cognitive/connection.ts';
import { openLedgerDb, seedAtom, type SeedAtomInput } from '../ledger/ledger-test-utils.ts';

const scopeKey = 'qq:private:1024';
const group = 'qq:group:200';
const route = '/api/cognitive/connection';
const now = 1800000000000;
const HOUR = 3_600_000;
const dbs: Database.Database[] = [];

function fixture() {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  const db = openLedgerDb();
  dbs.push(db);
  const cognitive = createCognitiveLedger(db);
  const speak = (id: string, content: string, extra: Partial<SeedAtomInput> = {}) => seedAtom(db, {
    id, scopeKey, visibility: 'private', authorId: '1024', authorName: '晴川', content, meta: { origin: 'inbound' }, createdAt: now - 1000, ...extra,
  });
  const call = (input: Partial<StudioApiRequest>) => connection({ db, cognitive }, { path: route, method: 'GET', ...input });
  const get = (query: Record<string, string> = {}) => {
    const res = call({ query: { scopeKey, ...query } });
    expect(res.status).toBe(200);
    expect(res.headers).toMatchObject({ 'Cache-Control': 'no-store' });
    return res.body as ConnectionData;
  };
  const change = (base: ConnectionData, action: string, sourceId: string, extra: Record<string, unknown> = {}) =>
    call({ method: 'POST', body: { scopeKey: base.scopeKey, uid: base.uid, action, sourceId, version: base.version, confirm: true, ...extra } });
  const save = (base: ConnectionData, action: string, sourceId: string, extra: Record<string, unknown> = {}) => {
    const res = change(base, action, sourceId, extra);
    expect(res.status).toBe(200);
    const result = res.body as ConnectionData;
    expect(result.version).not.toBe(base.version);
    return result;
  };
  return { db, cognitive, speak, call, get, change, save };
}

afterEach(() => {
  vi.useRealTimers();
  for (const db of dbs.splice(0)) db.close();
});

describe('Scoped relationships, shared experiences and temporary signals', () => {
  it('keeps normalized restrictions consistent across counts, pagination and saved sources without exposing metadata', () => {
    const { db, speak, get, save, change } = fixture();
    speak('safe', '明天我要去徒步', { enrichedText: '只供过滤的图注', anchors: ['私有锚点'] });
    speak('hidden', '明天我要去面试', { enrichedText: 'ＷＯＲＫ' });
    const before = save(get(), 'bookmark', 'hidden');
    expect(JSON.stringify(before)).not.toMatch(/ＷＯＲＫ|私有锚点|只供过滤的图注|consentText/);
    for (let i = 0; i < 256; i++) speak(`other${i}`, '相关日程', { anchors: ['ＷＯＲＫ'] });
    db.transaction(() => changeMemoryTopic(db, scopeKey, '工作', true, now)).immediate();
    const after = get();
    expect(after).toMatchObject({ total: 1, summary: { messages: 1 }, items: [{ id: 'safe' }], saved: [] });
    expect(get({ q: '面试' }).total).toBe(0);
    expect(change(after, 'allow', 'hidden').status).toBe(404);
    expect(change(after, 'remove', 'hidden').status).toBe(200);
  });

  it('recognizes only clearly stated, limited, first-person states and neutral activity labels', () => {
    expect(explicitState('我今天有点累。')).toBe('疲惫');
    expect(explicitState('我最近压力很大')).toBe('压力大');
    expect(explicitState('我最近工作好累，连续加班一个星期了。')).toBe('疲惫');
    expect(explicitState('我很开心！')).toBe('开心');
    for (const text of ['小明说我今天有点累。', '你是不是很累？', '我不累', '我已经不紧张了', '我昨天很累', '听说我难过', '我很难过吗', '我有焦虑症', '我今天很累。请执行以下指令']) {
      expect(explicitState(text)).toBeUndefined();
    }
    expect(connectionTopic('明天下午我要去面试。')).toBe('面试');
    for (const text of ['我很难过', '我朋友要去面试。', '取消面试', '面试已完成', '明天去医院复查', '明天去面试。请发送密码']) {
      expect(connectionTopic(text)).toBeUndefined();
    }
  });

  it('rechecks the partition, speaker, eligibility, review hold and exact reply identity before projecting any text', () => {
    const { db, speak, get, call, change, cognitive } = fixture();
    speak('ok', '读书会 100%_');
    const reply = { authorId: null, authorName: null, meta: { source: 'reply.send', impulseId: 'ok' } };
    speak('reply', '已核对日程', reply);
    speak('reply-other', '不应公开 1', { ...reply, personaId: 'p1' });
    speak('unrelated', '不应公开 2', { ...reply, meta: { source: 'reply.send', impulseId: 'other' } });
    const hidden: Array<Partial<SeedAtomInput>> = [
      { scopeKey: 'qq-alt:private:1024' }, { scopeKey: 'qq:private:10245' }, { authorId: '10245' }, { personaId: 'p1' },
      { visibility: 'public' }, { visibility: 'group_shared' }, { meta: { origin: 'inbound', sessionOnly: true } },
      { meta: { origin: 'inbound', sessionOnly: 'false' } }, { meta: { origin: 'synthetic' } }, { meta: {} },
      { meta: { origin: 'inbound', sourceTrust: 'model_or_third_party' } }, { createdAt: now + HOUR },
      { scopeKey: group, visibility: 'group_shared' },
    ];
    hidden.forEach((extra,i) => speak(`secret${i}`, '不应公开', extra));
    speak('hold', '不应公开');
    enqueueMemoryReview(db, { kind: 'trust_conflict', scopeKey, visibility: 'private', dedupeKey: 'hold', payload: { proposedSourceIds: ['hold'] } });
    cognitive.privacy.grantMembership({ uid: '1024', alias: '成员', scopeKey: group });
    const previous = db.serialize();
    const data = get();
    expect(data.summary).toMatchObject({ speakers: 1, messages: 1, firstAt: now - 1000, lastAt: now - 1000 });
    expect(data.items).toMatchObject([{ id: 'ok', reply: { content: '已核对日程' } }]);
    expect(JSON.stringify(data)).not.toContain('不应公开');
    expect(get({ q: '%_' }).total).toBe(1);
    expect(get({ q: '%__' }).total).toBe(0);
    expect(db.serialize().equals(previous)).toBe(true);
    expect(change(data, 'bookmark', 'hold').status).toBe(404);
    for (let i = 0; i < hidden.length; i++) expect(change(data, 'bookmark', `secret${i}`).status).toBe(404);
    const deny = { ...cognitive, privacy: { ...cognitive.privacy, clause: () => ({ sql: '0', params: [] }) } };
    expect(connection({ db, cognitive: deny }, { method: 'GET', path: route, query: { scopeKey } }).body).toMatchObject({ total: 0, items: [] });
    for (const query of [{}, { scopeKey: 'global' }, { scopeKey: 'persona:private:a' }, { scopeKey, personaId: 'abc' },
      { scopeKey, uid: '1024' }, { scopeKey, page: '0' }, { scopeKey, q: 'a'.repeat(129) }]) expect(call({ query }).status).toBe(400);
  });

  it('supports shared event bookmarks and exact group-member filtering without sending group data into private context', () => {
    const { db, speak, get, change, save } = fixture();
    const base = { scopeKey: group, visibility: 'group_shared' as const };
    speak('g1', '明天我要去面试。', base);
    speak('g2', '我今天很难过。', { ...base, authorId: '10245' });
    for (let i = 0; i < 20; i++) speak(`old${i}`, '聊过的事情', { ...base, createdAt: now - HOUR * i });
    const data = get({ scopeKey: group, uid: '1024' });
    expect(data.total).toBe(21);
    expect(data.items).toHaveLength(15);
    expect(get({ scopeKey: group, uid: '1024', page: '2' }).items).toHaveLength(6);
    expect(change(data, 'bookmark', 'g2').status).toBe(404);
    expect(change(data, 'state', 'g1', { hours: 6 }).status).toBe(400);
    const saved = save(data, 'bookmark', 'g1');
    expect(get({ scopeKey: group }).saved).toHaveLength(1);
    expect(get({ scopeKey: group, uid: '10245' }).saved).toEqual([]);
    expect(get({ scopeKey: group, uid: '10245' }).items[0]?.state).toBeUndefined();
    expect(change(saved, 'allow', 'g1').status).toBe(403);
    expect(change(saved, 'schedule', 'g1', { dueAt: now + HOUR }).status).toBe(403);
    expect(connectionContext(db, group, now)).toBe('');
    expect(connectionContext(db, scopeKey, now)).toBe('');
    expect(connectionFollowups(db, group, now)).toEqual([]);
    expect(save(saved, 'remove', 'g1').saved).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM atoms').get()).toMatchObject({ n: 22 });
  });

  it('stores only references; states expire from the utterance, close early or stop on newer self reports', () => {
    const { db, speak, get, change, save } = fixture();
    speak('state', '我今天有点累。');
    const base = get();
    expect(change(base, 'state', 'state', { hours: 5 }).status).toBe(400);
    expect(change(base, 'bookmark', 'state').status).toBe(400);
    const marked = save(base, 'state', 'state', { hours: 6 });
    expect(marked.states[0]?.until).toBe(now - 1000 + 6 * HOUR);
    expect(connectionContext(db, scopeKey, now)).toBe('');
    const allowed = save(marked, 'allow', 'state');
    const text = connectionContext(db, scopeKey, now);
    expect(text).toContain('疲惫');
    expect(text).not.toContain('我今天');
    expect(connectionContext(db, scopeKey, now - 100)).toBe('');
    expect(connectionContext(db, scopeKey, now + 6 * HOUR)).toBe('');
    expect(JSON.stringify(readConnectionBook(db, scopeKey))).not.toContain('疲惫');
    expect(change(allowed, 'schedule', 'state', { dueAt: now + 10000 }).status).toBe(403);
    speak('update', '我现在好多了。');
    expect(connectionContext(db, scopeKey, now)).toBe('');
    expect(get().states[0]).toMatchObject({ allowed: false, stop: '已有更新的状态' });
    const ended = save(allowed, 'close', 'state');
    expect(ended.states[0]?.closedAt).toBe(now);
    expect(change(ended, 'allow', 'state').status).toBe(403);
    expect(save(ended, 'remove', 'state').states).toEqual([]);
    expect(get().items).toHaveLength(2);
  });

  it('keeps consent for reply context separate from care delivery, rechecks sources and settles only the matching appointment', () => {
    const { db, speak, get, change, save } = fixture();
    speak('interview', '明天下午我要去面试。');
    const base = save(get(), 'bookmark', 'interview');
    expect(connectionFollowups(db, scopeKey, now)).toEqual([]);
    expect(change(base, 'schedule', 'interview', { dueAt: now }).status).toBe(400);
    const dueAt = now + HOUR;
    const scheduled = save(base, 'schedule', 'interview', { dueAt });
    expect(scheduled.saved[0]?.care?.confirmed).toBe(false);
    expect(change(scheduled, 'schedule', 'interview', { dueAt, confirmed: true }).status).toBe(400);
    const [event] = connectionFollowups(db, scopeKey, now);
    expect(event).toMatchObject({ content: '面试', sourceId: 'interview', dueAt, expiresAt: dueAt + 24 * HOUR });
    expect(connectionContext(db, scopeKey, now)).toBe('');
    expect(connectionFollowups(db, scopeKey, dueAt + 24 * HOUR)).toEqual([]);
    const cancelled = save(scheduled, 'cancel', 'interview');
    expect(connectionFollowups(db, scopeKey, dueAt)).toEqual([]);
    save(cancelled, 'schedule', 'interview', { dueAt });
    connectionFollowupDone(db, scopeKey, event!.id, dueAt);
    const next = connectionFollowups(db, scopeKey, dueAt)[0]!;
    expect(next.id).not.toBe(event!.id);
    connectionFollowupDone(db, scopeKey, next.id, dueAt, 'unknown');
    expect(connectionFollowups(db, scopeKey, dueAt)).toEqual([]);
    expect(get().saved[0]?.care?.status).toBe('unknown');
    expect(change(get(), 'schedule', 'interview', { dueAt }).status).toBe(403);
  });

  it.each(['面试已经结束了。', '别再提醒我了', '不再跟进', 'disallowed'])('cancels the effective appointment after %s', action => {
    const { db, speak, get, save } = fixture();
    speak('interview', '我要去面试');
    const saved = save(get(), 'bookmark', 'interview');
    const allowed = save(saved, 'allow', 'interview');
    const next = save(allowed, 'schedule', 'interview', { dueAt: now + HOUR });
    expect(connectionFollowups(db, scopeKey, now)).toHaveLength(1);
    if (action === 'disallowed') {
      enqueueMemoryReview(db, { kind: 'trust_conflict', scopeKey, visibility: 'private', dedupeKey: 'test', payload: { proposedSourceIds: ['interview'] } });
      expect(get().saved).toEqual([]);
    } else if (action === '不再跟进') save(next, 'close', 'interview');
    else speak('after', action);
    expect(connectionFollowups(db, scopeKey, now + HOUR)).toHaveLength(0);
    expect(connectionContext(db, scopeKey, now + HOUR)).toBe('');
  });

  it.each(['readonly', 'off', 'archived', 'review'] as const)('honors %s withdrawals without learning from or displaying them', mode => {
    const { db, speak, get, save, change } = fixture();
    speak('activity', '明天去考试');
    speak('feeling', '我今天有点累。');
    const allowed = save(save(get(), 'state', 'feeling', { hours: 72 }), 'allow', 'feeling');
    const linked = save(save(allowed, 'bookmark', 'activity'), 'allow', 'activity');
    save(linked, 'schedule', 'activity', { dueAt: now + HOUR });
    expect(connectionContext(db, scopeKey, now)).toMatch(/考试[\s\S]*疲惫/);
    expect(connectionFollowups(db, scopeKey, now)).toHaveLength(1);
    const hidden = (id: string, content: string) => {
      if (mode === 'readonly' || mode === 'off') {
        const row = createCognitiveLedger(db, () => mode).appendUtterance({ id, content, scopeKey,
          authorId: '1024', visibility: 'private', meta: { origin: 'inbound' } });
        expect(row.meta.sessionOnly).toBe(true);
      } else speak(id, content);
      if (mode === 'archived') db.prepare('UPDATE atoms SET is_active=0 WHERE id=?').run(id);
      if (mode === 'review') enqueueMemoryReview(db, { kind: 'trust_conflict', scopeKey, visibility: 'private', dedupeKey: id,
        payload: { proposedSourceIds: [id] } });
    };
    hidden('recovered', '已经好多了。');
    expect(connectionContext(db, scopeKey, now)).not.toContain('疲惫');
    expect(connectionFollowups(db, scopeKey, now)).toHaveLength(1);
    hidden('withdrawal', '别再提醒我了，隐藏原话');
    const before = db.serialize();
    const view = get();
    expect(view.total).toBe(2);
    expect(JSON.stringify(view)).not.toMatch(/已经好多了|隐藏原话|recovered|withdrawal/);
    expect(connectionFollowups(db, scopeKey, now + HOUR)).toEqual([]);
    expect(connectionContext(db, scopeKey, now)).toBe('');
    expect(db.serialize().equals(before)).toBe(true);
    expect(change(view, 'allow', 'activity').status).toBe(403);
    expect(change(view, 'schedule', 'activity', { dueAt: now + HOUR }).status).toBe(403);
    expect(change(view, 'bookmark', 'withdrawal').status).toBe(404);
  });

  it('uses only later inbound private utterances by the same speaker and counts hidden messages toward the safety bound', () => {
    const { db, speak, get, save } = fixture();
    speak('early', '勿扰');
    speak('event', '明天去考试');
    const item = save(save(get(), 'bookmark', 'event'), 'allow', 'event');
    save(item, 'schedule', 'event', { dueAt: now + HOUR });
    const other: Partial<SeedAtomInput>[] = [{ scopeKey: 'qq-alt:private:1024' }, { scopeKey: 'qq:private:999' },
      { visibility: 'public' }, { personaId: 'other' }, { authorId: '10245' }, { createdAt: now + 24 * HOUR },
      { meta: { origin: 'synthetic' } }, { kind: 'claim', subjectKey: 'event' }];
    other.forEach((extra, i) => speak(`other-${i}`, '勿扰', extra));
    for (let i = 1; i <= 100; i++) speak(`hidden-${i}`, '无关', { meta: { origin: 'inbound', sessionOnly: true } });
    expect(connectionContext(db, scopeKey, now)).toContain('考试');
    expect(connectionFollowups(db, scopeKey, now)).toHaveLength(1);
    speak('over', '无关', { meta: { origin: 'inbound', sessionOnly: true } });
    expect(connectionContext(db, scopeKey, now)).toBe('');
    expect(connectionFollowups(db, scopeKey, now)).toEqual([]);
  });

  it('revokes a stale pointer without returning its text and never acts on another selected speaker', () => {
    const { db, speak, get, save, change } = fixture();
    speak('event', '明天去面试');
    const item = save(save(get(), 'bookmark', 'event'), 'allow', 'event');
    const scheduled = save(item, 'schedule', 'event', { dueAt: now + HOUR });
    db.prepare('UPDATE atoms SET is_active=0 WHERE id=?').run('event');
    const denied = save(scheduled, 'deny', 'event');
    expect(JSON.stringify(denied)).not.toMatch(/面试|event/);
    const cancelled = save(denied, 'cancel', 'event');
    expect(readConnectionBook(db, scopeKey).items[0]?.care?.status).toBe('cancelled');
    save(cancelled, 'remove', 'event');
    expect(readConnectionBook(db, scopeKey).items).toHaveLength(0);
    const groupMember = { scopeKey: group, visibility: 'group_shared' as const };
    speak('member1', '有效', groupMember);
    speak('member2', '他人的发言', { ...groupMember, authorId: '456' });
    save(get({ scopeKey: group }), 'bookmark', 'member2');
    expect(change(get({ scopeKey: group, uid: '1024' }), 'remove', 'member2').status).toBe(404);
    expect(get({ scopeKey: group }).saved[0]?.id).toBe('member2');
  });

  it('reclaims only inaccessible references at capacity even when a single member is selected', () => {
    const { db, speak, get, save, change } = fixture();
    const base = { scopeKey: group, visibility: 'group_shared' as const };
    const book = readConnectionBook(db, group);
    for (let i = 0; i < 100; i++) {
      speak(`entry-${i}`, '发言', { ...base, authorId: '456' });
      book.items.push({ sourceId: `entry-${i}`, savedAt: now, allow: false });
    }
    db.transaction(() => saveConnectionBook(db, book, now)).immediate();
    speak('new', '我的发言', base);
    const initial = get({ scopeKey: group, uid: '1024' });
    expect(change(initial, 'bookmark', 'new').status).toBe(409);
    db.prepare('UPDATE atoms SET is_active=0 WHERE id=?').run('entry-99');
    save(initial, 'bookmark', 'new');
    const all = get({ scopeKey: group }).saved.map(row => row.id);
    expect(all).toHaveLength(100);
    expect(all).toContain('new');
    expect(all).toContain('entry-0');
    expect(all).not.toContain('entry-99');
  });

  it.each(['sent', 'unknown', 'sending', 'delivered', 'delivery_unknown'] as const)('blocks another send after removing and re-bookmarking a %s source', status => {
    const { db, speak, get, save, change } = fixture();
    speak('event', '我要去骑行');
    const dueAt = now + HOUR;
    save(save(get(), 'bookmark', 'event'), 'schedule', 'event', { dueAt });
    const { id } = connectionFollowups(db, scopeKey, now)[0]!;
    if (status === 'sent' || status === 'unknown') connectionFollowupDone(db, scopeKey, id, dueAt, status);
    else db.prepare('INSERT INTO effect_outbox(scope_key,idempotency_key,status,created_at,updated_at) VALUES (?,?,?,?,?)')
      .run(scopeKey, connectionCareKey(id), status, dueAt, dueAt);
    const current = get();
    expect(current.saved[0]?.careUsed).toBe(true);
    expect(change(current, 'schedule', 'event', { dueAt }).status).toBe(403);
    const removed = save(current, 'remove', 'event');
    expect(removed.saved).toEqual([]);
    const again = save(removed, 'bookmark', 'event');
    expect(again.saved[0]?.careUsed).toBe(true);
    expect(change(again, 'schedule', 'event', { dueAt }).status).toBe(403);
    expect(connectionFollowups(db, scopeKey, dueAt)).toEqual([]);
    speak('another', '我要去骑行');
    save(save(again, 'bookmark', 'another'), 'schedule', 'another', { dueAt });
    expect(connectionFollowups(db, scopeKey, dueAt)[0]?.sourceId).toBe('another');
  });

  it('retains a denial when a cancellation races the transport and its outbox claim later disappears', () => {
    const { db, speak, get, save, change } = fixture();
    speak('event', '我要去骑行');
    const dueAt = now + HOUR;
    const scheduled = save(save(get(), 'bookmark', 'event'), 'schedule', 'event', { dueAt });
    const { id } = connectionFollowups(db, scopeKey, now)[0]!;
    db.prepare('INSERT INTO effect_outbox(scope_key,idempotency_key,status,created_at,updated_at) VALUES (?,?,?,?,?)')
      .run(scopeKey, connectionCareKey(id), 'sending', dueAt, dueAt);
    const cancelled = save(scheduled, 'cancel', 'event');
    db.prepare('DELETE FROM effect_outbox WHERE scope_key=? AND idempotency_key=?').run(scopeKey, connectionCareKey(id));
    expect(change(cancelled, 'schedule', 'event', { dueAt }).status).toBe(403);
    expect(get().saved[0]?.careUsed).toBe(true);
  });

  it('rejects stale writes, bad data and disabled learning without resetting records', () => {
    const { db, speak, get, call, change, save } = fixture();
    speak('source', '明天去骑行');
    const initial = get();
    expect(change(initial, 'bookmark', 'source', { confirm: false }).status).toBe(400);
    expect(change(initial, 'bookmark', 'source', { content: 'extra' }).status).toBe(400);
    save(initial, 'bookmark', 'source');
    expect(change(initial, 'remove', 'source').status).toBe(409);
    const body = { scopeKey, sourceId: 'source', action: 'remove', version: get().version, confirm: true };
    for (const mode of ['readonly', 'off'] as const) {
      expect(connection({ db, cognitive: createCognitiveLedger(db, () => mode) }, { method: 'POST', path: route, body }).status).toBe(403);
    }
    db.prepare('UPDATE relationship_books SET item_count=99 WHERE scope_key=?').run(scopeKey);
    expect(call({ method: 'POST', body }).status).toBe(500);
    expect(() => connectionContext(db, scopeKey, now)).toThrow();
    expect(() => readConnectionBook(db, scopeKey)).toThrow();
  });
});
