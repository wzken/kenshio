import { expect, it, vi } from 'vitest';
import { calendarRecallClause, memoryDate, timeCandidateSeqs } from '../../src/ledger/memory-time.ts';
import { createPrivacyWall } from '../../src/ledger/privacy.ts';
import { createRecallService } from '../../src/ledger/recall.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { insertVector, openLedgerDb, openVectorLedgerDb, seedAtom } from './ledger-test-utils.ts';

it('shares one formatter for repeated dates and uses Shanghai consistently for an invalid stored timezone', () => {
  const NativeFormatter = Intl.DateTimeFormat;
  const createFormatter = vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(function (locales, options) {
    return new NativeFormatter(locales, options);
  });
  try {
    const at = Date.parse('2026-12-31T16:30:00Z');
    const shanghai = calendarRecallClause('今天', at, 'Asia/Shanghai');

    expect(memoryDate(at, 'Invalid/StoredZone')).toBe('2027-01-01');
    expect(memoryDate(at + 1, 'Invalid/StoredZone')).toBe('2027-01-01');
    expect(calendarRecallClause('今天', at, ' Invalid/StoredZone ')).toEqual(shanghai);
    expect(createFormatter).toHaveBeenCalledTimes(1);

    expect(memoryDate(at, 'America/Los_Angeles')).toBe('2026-12-31');
    expect(memoryDate(at + 1, 'America/Los_Angeles')).toBe('2026-12-31');
    expect(calendarRecallClause('今天', at, ' America/Los_Angeles ')).not.toEqual(shanghai);
    expect(createFormatter).toHaveBeenCalledTimes(2);
  } finally {
    createFormatter.mockRestore();
  }
});

it('retrieves overlapping events and creation dates within a local month portion and applies privacy', () => {
  const db = openLedgerDb();
  try {
    const timezone = 'Asia/Shanghai';
    const scopeKey = 'qq:private:alice';
    const now = Date.UTC(2026, 11, 20);
    const viewer = { scopeKey, chatType: 'private', network: 'qq', now } as const;
    const privacy = createPrivacyWall(db).clause(viewer, 'a');
    const seed = (id: string, extras: Partial<Parameters<typeof seedAtom>[1]>) => seedAtom(db,
      { id, scopeKey, visibility: 'private', kind: 'claim', subjectKey: id, createdAt: now, ...extras });
    const episode = seed('episode', { meta: { category: 'episode', validFrom: Date.UTC(2026, 10, 29), validUntil: Date.UTC(2026, 11, 2) } });
    const fact = seed('fact', { createdAt: Date.UTC(2026, 10, 30, 16) });
    const prior = seed('before-local-midnight', { createdAt: Date.UTC(2026, 10, 30, 15, 59, 59) });
    seed('other-scope', { scopeKey: 'qq:private:bob', createdAt: Date.UTC(2026, 11, 1) });
    seed('inactive', { createdAt: Date.UTC(2026, 11, 3) });
    db.prepare("UPDATE atoms SET is_active = 0 WHERE id = 'inactive'").run();
    expect(timeCandidateSeqs(db, privacy, calendarRecallClause('12月初发生了什么', now, timezone)!, 10)).toEqual([episode, fact]);
    expect(timeCandidateSeqs(db, privacy, calendarRecallClause('11月份的记录', now, timezone)!, 10)).toEqual([episode, prior]);
    expect(calendarRecallClause('随便聊聊', now, timezone)).toBeUndefined();
  } finally {
    db.close();
  }
});

it('keeps calendar-day precision across DST transitions and year boundaries', () => {
  const db = openLedgerDb();
  try {
    const scopeKey = 'qq:private:alice';
    const now = Date.parse('2027-01-04T12:00:00Z');
    const viewer = { scopeKey, chatType: 'private', network: 'qq', now } as const;
    const privacy = createPrivacyWall(db).clause(viewer, 'a');
    const seed = (id: string, at: string) => seedAtom(db, {
      id, scopeKey, visibility: 'private', kind: 'claim', subjectKey: id, createdAt: Date.parse(at),
    });
    const calendar = (text: string, timezone = ' America/New_York ') =>
      timeCandidateSeqs(db, privacy, calendarRecallClause(text, now, timezone)!, 10);

    seed('before-spring-day', '2026-03-08T04:59:59Z');
    const springStart = seed('spring-start', '2026-03-08T05:00:00Z');
    const springEnd = seed('spring-end', '2026-03-09T03:59:59Z');
    seed('after-spring-day', '2026-03-09T04:00:00Z');
    expect(calendar('2026年3月8日发生了什么？')).toEqual([springEnd, springStart]);

    seed('before-fall-day', '2026-11-01T03:59:59Z');
    const fallStart = seed('fall-start', '2026-11-01T04:00:00Z');
    const fallEnd = seed('fall-end', '2026-11-02T04:59:59Z');
    seed('after-fall-day', '2026-11-02T05:00:00Z');
    expect(calendar('2026-11-01发生了什么？')).toEqual([fallEnd, fallStart]);

    seed('before-shift-at-midnight', '2026-09-06T03:59:59Z');
    const afterShift = seed('after-shift-at-midnight', '2026-09-06T04:00:00Z');
    expect(calendar('2026-09-06', 'America/Santiago')).toEqual([afterShift]);

    const tuesday = seed('last-tuesday', '2026-12-29T12:00:00Z');
    const wednesday = seed('last-wednesday', '2026-12-30T12:00:00Z');
    const thursday = seed('last-thursday', '2026-12-31T12:00:00Z');
    const monday = seed('this-monday', '2027-01-04T12:00:00Z');
    const earlyDecember = seed('early-december', '2026-12-05T12:00:00Z');
    const nextDecember = seed('next-december', '2027-12-05T12:00:00Z');
    expect(calendar('12月初发生了什么？')).toEqual([earlyDecember]);
    expect(calendar('2027年12月初发生了什么？')).toEqual([nextDecember]);
    expect(calendar('上周三发生了什么？')).toEqual([wednesday]);
    expect(calendar('上星期三发生了什么？')).toEqual([wednesday]);
    expect(calendar('上周和本周发生了什么？')).toEqual([monday, thursday, wednesday, tuesday]);
    expect(calendar('从上周二到上周四发生了什么？')).toEqual([thursday, wednesday, tuesday]);
    expect(calendar('本周一和上周三发生了什么？')).toEqual([monday, wednesday]);
    expect(calendarRecallClause('上周出门了，本周发生了什么？', now, 'America/New_York')).toBeUndefined();
    expect(calendar('2026年2月30日发生了什么？')).toEqual([]);
  } finally {
    db.close();
  }
});

it('applies automatic calendar bounds before FTS, vector, alias, and graph candidate limits', () => {
  const db = openVectorLedgerDb();
  try {
    const scopeKey = 'qq:group:100';
    const now = Date.parse('2026-03-15T12:00:00Z');
    const viewer = { scopeKey, chatType: 'group', network: 'qq', now } as const;
    const ledger = createCognitiveLedger(db);
    const outside = Array.from({ length: 40 }, (_, i) => ledger.appendClaim({ scopeKey, visibility: 'group_shared',
      subjectKey: `outside:${i}`, content: '小李望远镜', createdAt: now }));
    for (const claim of outside) insertVector(db, 'vec_atoms_hot', claim.seq, [1, 0, 0, 0]);
    const inside = ledger.appendClaim({ scopeKey, visibility: 'group_shared', subjectKey: 'inside',
      content: '小李的望远镜收在蓝色箱子里。', createdAt: now - 86_400_000 });
    insertVector(db, 'vec_atoms_hot', inside.seq, [0.6, 0.8, 0, 0]);
    db.prepare("INSERT INTO links (src_id,dst_id,relation,scope_key,visibility,created_at) VALUES (?,?,'RELATES',?,'group_shared',?)")
      .run(inside.id, outside[0]!.id, scopeKey, now);
    ledger.privacy.grantMembership({ scopeKey, uid: 'alice', alias: '小李', lastSeen: now });
    const recall = createRecallService(db);
    const query = { scopeKey, viewer, embedding: new Float32Array([1, 0, 0, 0]), candidateLimit: 1,
      automatic: { inboundAtomIds: [] } } as const;
    const dated = recall.recall({ ...query, text: '昨天小李的望远镜放在哪儿？' });
    expect(dated.hits.map(({ atomId, paths }) => [atomId, paths])).toEqual([[inside.id, ['fts', 'hot', 'alias', 'time']]]);
    expect(recall.recall({ ...query, text: '前天小李的望远镜放在哪儿？' }).hits).toEqual([]);
    expect(recall.recall({ ...query, text: '2026年2月30日小李的望远镜放在哪儿？' }).hits).toEqual([]);
    expect(recall.recall({ ...query, text: '13月1日小李的望远镜放在哪儿？' }).hits).toEqual([]);
    expect(recall.recall({ ...query, automatic: undefined, text: '前天小李的望远镜放在哪儿？' }).hits.length).toBeGreaterThan(0);
  } finally {
    db.close();
  }
});

it('requires topical evidence for dated automatic questions and preserves timelines and explicit recall', () => {
  const db = openLedgerDb();
  try {
    const scopeKey = 'qq:private:alice';
    const now = Date.parse('2026-03-15T12:00:00Z');
    const viewer = { scopeKey, chatType: 'private', network: 'qq', now } as const;
    const ledger = createCognitiveLedger(db);
    const rain = ledger.appendClaim({ scopeKey, visibility: 'private', subjectKey: 'rain',
      content: '我觉得昨天这个雨下得很大。', createdAt: now - 86_400_000 });
    const telescope = ledger.appendClaim({ scopeKey, visibility: 'private', subjectKey: 'telescope',
      content: '望远镜收在蓝色箱子里。', createdAt: now - 86_400_000 });
    const diet = ledger.appendClaim({ scopeKey, visibility: 'private', subjectKey: 'diet',
      content: '忌口花生和牛奶。', createdAt: now - 400 * 86_400_000 });
    const recall = createRecallService(db, { timezone: () => 'Not/AZone' });
    const automatic = (text: string) => recall.recall({ scopeKey, text, viewer, automatic: { inboundAtomIds: [] } }).hits;

    expect(automatic('昨天为什么蓝屏？')).toEqual([]);
    expect(automatic('那你觉得呢？')).toEqual([]);
    expect(automatic('这个呢？')).toEqual([]);
    expect(automatic('昨天望远镜在哪儿？').map(({ atomId, paths }) => [atomId, paths])).toEqual([[telescope.id, ['fts', 'time']]]);
    expect(automatic('昨天发生了什么？').map(({ atomId }) => atomId)).toEqual(expect.arrayContaining([rain.id, telescope.id]));
    expect(automatic('昨天和今天发生了什么？').map(({ atomId }) => atomId)).toEqual(expect.arrayContaining([rain.id, telescope.id]));
    for (const phrase of ['今天', '明天', '后天', '本周', '下周', '本月', '今天3月15日']) {
      expect(automatic(`我${phrase}想点奶茶，你还记得我忌口什么吗？`).map(({ atomId }) => atomId)).toContain(diet.id);
    }
    expect(automatic('今天才想起来昨天说的望远镜放哪儿了？').map(({ atomId }) => atomId)).toContain(telescope.id);
    expect(recall.recall({ scopeKey, text: '昨天为什么蓝屏？', viewer }).hits.map(({ atomId }) => atomId)).toContain(rain.id);
  } finally {
    db.close();
  }
});
