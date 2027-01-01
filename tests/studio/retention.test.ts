import { expect, it, onTestFinished, vi } from 'vitest';
import { dayMs, retentionFactors } from '../../src/ledger/retention.ts';
import { createCognitiveLedger } from '../../src/ledger/service.ts';
import { createRecallService } from '../../src/ledger/recall.ts';
import { retention } from '../../src/studio/retention.ts';
import { openLedgerDb } from '../ledger/ledger-test-utils.ts';

const scopeKey = 'qq:group:100';
const visibility = 'group_shared';
const path = '/api/cognitive/retention';
const future = 1_800_000_000_000;
function setup() {
  const db = openLedgerDb();
  const now = vi.spyOn(Date, 'now').mockReturnValue(future);
  onTestFinished(() => { db.close(); now.mockRestore(); });
  const cognitive = createCognitiveLedger(db);
  const append = (content: string, days: number, meta: Record<string, unknown> = {}, expiresAt?: number) => cognitive.appendClaim({
    scopeKey, visibility, createdAt: future - days * dayMs, content, subjectKey: content, meta, expiresAt,
  });
  const list = (query: Record<string, string | undefined> = {}) => retention({ db, cognitive }, { method: 'GET', path, query: { scopeKey, ...query } });
  const current = () => (list().body as { items: Array<{ id: string; version: string; mode: string; factor: number }> }).items[0]!;
  const write = (row: ReturnType<typeof current>, mode: string, patch: Record<string, unknown> = {}) => retention({ db, cognitive }, {
    method: 'PUT', path, body: { scopeKey, atomId: row.id, version: row.version, mode, confirm: true, ...patch },
  });
  return { append, list, current, write, cognitive, db, now };
}

it('uses literal filters, exact scopes, distinct overlapping counts and real expiry', () => {
  const { append, list, cognitive, now } = setup();
  append('读取过 100% 的计划', 20);
  append('群内约定', 2, { sourceTrust: 'inbound_group' }, future + 1);
  append('手工确认', 180, { sourceTrust: 'admin_explicit' });
  append('待办', 1, { openLoop: { status: 'open', dueAt: future } });
  append('误导内容', 1, { sessionOnly: true });
  cognitive.appendClaim({ scopeKey: 'qq-work:group:100', visibility: 'public', subjectKey: 'other', content: '误导跨会话' });
  const page = list();
  expect(page).toMatchObject({ status: 200, headers: { 'Cache-Control': 'no-store' },
    body: { counts: { all: 4, idle: 2, expiring: 1, protected: 3, manual: 0 }, total: 4 } });
  expect(JSON.stringify(page)).not.toContain('误导');
  expect(list({ q: '%' }).body).toMatchObject({ total: 1 });
  expect(list({ q: '#1' }).body).toMatchObject({ total: 1, items: [{ seq: 1 }] });
  expect(list({ filter: 'idle' }).body).toMatchObject({ total: 2 });
  expect(list({ filter: 'expiring' }).body).toMatchObject({ items: [{ label: '群内约定', expiring: true }] });
  for (const query of [{ q: 'x'.repeat(161) }, { page: '-1' }, { filter: 'bogus' }, { scopeKey: 'all' }, { personaId: 'x' }]) {
    expect(list(query).status).toBe(400);
  }
  now.mockReturnValue(future + 1);
  expect(list({ filter: 'expiring' }).body).toMatchObject({ total: 0 });
});

it('isolates malformed claim metadata in every filter and refuses to edit it', () => {
  const { db, append, list, current, write } = setup();
  append('可用', 20, { sourceTrust: 'inbound_group' });
  const broken = append('不可用', 20, { sourceTrust: 'inbound_group' });
  const before = current();
  db.prepare('UPDATE atoms SET meta=? WHERE id=?').run('{', broken.id);
  const counts = { all: 1, idle: 1, expiring: 0, manual: 0, protected: 1 };
  for (const [filter, total] of Object.entries(counts)) {
    const result = list({ filter });
    expect(result).toMatchObject({ status: 200, body: { counts, total } });
    expect(JSON.stringify(result.body)).not.toContain('不可用');
  }
  expect(write(before, 'boost').status).toBe(404);
  expect(db.prepare('SELECT meta FROM atoms WHERE id=?').pluck().get(broken.id)).toBe('{');
});

it('reorders real FTS hits at the next recall, without writing on inspection or exposing another scope', () => {
  const { append, db, list, write } = setup();
  append('湖畔集合 · 甲', 8);
  append('湖畔集合 · 乙', 8);
  const service = createRecallService(db);
  const ask = () => service.recall({ scopeKey, viewer: { scopeKey, network: 'qq', chatType: 'group', now: future }, text: '湖畔集合' }).hits;
  const initial = ask();
  expect(initial).toHaveLength(2);
  const target = initial[1]!;
  const { items } = list({ q: `#${target.seq}` }).body as { items: Array<{ id: string; mode: string; factor: number; version: string }> };
  expect(write(items[0]!, 'boost').status).toBe(200);
  expect(ask()[0]?.atomId).toBe(target.atomId);
  expect(ask()[0]!.score).toBeGreaterThan(target.score);
  expect(db.prepare('SELECT SUM(access_count) FROM atoms').pluck().get()).toBe(0);
});

it('writes one versioned override without changing ledger history or popularity; ABA, read-only and expiry are rechecked', () => {
  const { db, append, list, current, write, now } = setup();
  const atom = append('实测倍率', 150, { sourceTrust: 'model_or_third_party' }, future + 3000);
  const initial = current();
  expect(initial.factor).toBeLessThan(1);
  expect(write(initial, 'boost', { confirm: false }).status).toBe(400);
  expect(write(initial, 'boost', { scopeKey: 'other:group:100' }).status).toBe(404);
  expect(write(initial, 'boost', { mode: 'erase' }).status).toBe(400);
  expect(write(initial, 'boost', { personaId: 'abc' }).status).toBe(400);
  expect(write(initial, 'boost').status).toBe(200);
  expect(retentionFactors(db, scopeKey, [atom], future).get(atom.id)).toBe(1.16);
  expect(list({ filter: 'manual' }).body).toMatchObject({ total: 1 });
  expect(write(initial, 'lower').status).toBe(409);
  expect(write(current(), 'lower').status).toBe(200);
  expect(retentionFactors(db, scopeKey, [atom], future).get(atom.id)).toBe(.72);
  expect(write(current(), 'auto').status).toBe(200);
  expect(current().factor).toBe(initial.factor);
  expect(list({ filter: 'manual' }).body).toMatchObject({ total: 0 });
  expect(write(initial, 'boost').status).toBe(409);
  expect(db.prepare('SELECT access_count, content, is_active, expires_at FROM atoms').all()).toEqual([
    { access_count: 0, content: '实测倍率', is_active: 1, expires_at: future + 3000 },
  ]);
  const before = current();
  for (const mode of ['off', 'readonly'] as const) {
    expect(retention({ db, cognitive: createCognitiveLedger(db, () => mode) }, {
      method: 'PUT', path, body: { scopeKey, atomId: atom.id, version: before.version, mode: 'boost', confirm: true },
    }).status).toBe(403);
  }
  now.mockReturnValue(future + 3000);
  expect(write(before, 'boost').status).toBe(404);
  expect(list().body).toMatchObject({ total: 0 });
});

it('refuses lowering high-trust and pending facts, rejects corrupted preferences without restoring defaults', () => {
  const { append, db, list, current, write } = setup();
  for (const sourceTrust of ['admin_explicit', 'inbound_group', 'inbound_private']) {
    append(sourceTrust, 20, { sourceTrust });
    expect(write(current(), 'lower').status).toBe(403);
  }
  const atom = append('预约', 2, { openLoop: { status: 'open', dueAt: future } });
  expect(write(current(), 'lower').status).toBe(403);
  expect(write(current(), 'boost').status).toBe(200);
  const item = current();
  db.prepare('UPDATE ledger_meta SET value=? WHERE key=?').run('not-json', `claim-retention:1:${atom.seq}`);
  expect(write(item, 'auto').status).toBe(503);
  expect(list().status).toBe(503);
  expect(() => retentionFactors(db, scopeKey, [atom], future)).toThrow('Invalid retention preference');
  expect(db.prepare('SELECT value FROM ledger_meta WHERE key=?').pluck().get(`claim-retention:1:${atom.seq}`)).toBe('not-json');
});
