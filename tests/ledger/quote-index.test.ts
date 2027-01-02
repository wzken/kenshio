import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import type { Database } from 'better-sqlite3';
import { Context } from '../../src/contracts.ts';
import { createPrivacyWall } from '../../src/ledger/privacy.ts';
import { buildQuoteIndexOffline, initConversationLedgerSchema } from '../../src/ledger/quote-index.ts';
import { assertLedgerLayout, initLedgerSchema } from '../../src/ledger/schema.ts';
import { invalidateRecordedSource, withheldMessage } from '../../src/ledger/turn-continuity.ts';
import * as conversation from '../../src/plugins/conversation-core.ts';
import * as storage from '../../src/plugins/storage-sqlite/index.ts';
import { openCompatDatabase } from '../../src/plugins/storage-sqlite/sqlite-driver.ts';
import { seedAtom } from './ledger-test-utils.ts';

const dbs: Database[] = [];
function fixture(indexed: boolean) {
  const { db } = openCompatDatabase(':memory:');
  dbs.push(db);
  if (indexed) initConversationLedgerSchema(db);
  else initLedgerSchema(db);
  return db;
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const db of dbs.splice(0)) db.close();
});

const key = 'qq:group:100';
const veto = (db: Database, id: string) => withheldMessage(db, key, 'qq', id);
const indexInfo = (db: Database) => db.prepare(`SELECT "unique", partial FROM pragma_index_list('atoms')
  WHERE name='idx_atoms_quote_veto'`).get();

it('conversation-core only creates the non-unique partial index on a new ledger', async () => {
  const ctx = new Context();
  try {
    await ctx.plugin(storage, { dbPath: ':memory:', dataDir: tmpdir() });
    const instance = await ctx.plugin(conversation);
    const db = ctx.storage.db;
    expect(indexInfo(db)).toEqual({ unique: 0, partial: 1 });
    expect(assertLedgerLayout(db)).toBe('current');
    await instance.dispose();
    db.exec('DROP INDEX idx_atoms_quote_veto');
    await ctx.plugin(conversation);
    expect(indexInfo(db)).toBeUndefined();
    expect(assertLedgerLayout(db)).toBe('current');
  } finally { await ctx.root.fiber.dispose(); }
});

it('does not read atoms or write an existing ledger at initialization, even when empty', () => {
  const db = fixture(false);
  for (const populated of [false, true]) {
    if (populated) seedAtom(db, { id: 'old' });
    db.pragma('query_only = ON');
    const prepare = vi.spyOn(db, 'prepare');
    initConversationLedgerSchema(db);
    expect(prepare.mock.calls.some(([sql]) => /\bFROM\s+(?:main\.)?atoms\b/i.test(sql))).toBe(false);
    prepare.mockRestore();
    expect(indexInfo(db)).toBeUndefined();
    db.pragma('query_only = OFF');
  }
});

it('offline creation validates format 10 and never replaces a conflicting object', () => {
  const db = fixture(false);
  seedAtom(db, { id: 'old', adapterId: 'qq', meta: { source: 'reply.send', platformMessageId: '1', modelUse: 'recalled' } });
  seedAtom(db, { id: 'damaged' });
  db.exec(`UPDATE atoms SET meta='{"modelUse":' WHERE id='damaged'`);
  expect(veto(db, '1')).toBe(true);
  buildQuoteIndexOffline(db);
  expect(indexInfo(db)).toEqual({ unique: 0, partial: 1 });
  expect(assertLedgerLayout(db)).toBe('current');
  expect(veto(db, '1')).toBe(true);
  expect(() => buildQuoteIndexOffline(db)).toThrow(/already exists/);
  const old = fixture(false);
  old.exec("UPDATE ledger_meta SET value='9' WHERE key='schema_version'");
  expect(() => buildQuoteIndexOffline(old)).toThrow(/Unsupported ledger schema/);
  expect(() => initConversationLedgerSchema(old)).toThrow(/Unsupported ledger schema/);
  expect(indexInfo(old)).toBeUndefined();
});

it.each([false, true])('keeps inbound precedence, JSON type and damage semantics (indexed=%s)', indexed => {
  const db = fixture(indexed);
  const meta = { source: 'reply.send', modelUse: 'blocked' };
  for (const [id, hold] of Object.entries({ blocked: 'blocked', pending: 'pending', unknown: 'other', jsonNull: null })) {
    seedAtom(db, { id, adapterId: 'qq', meta: { ...meta, platformMessageId: id, modelUse: hold } });
    expect(veto(db, id)).toBe(true);
  }
  seedAtom(db, { id: 'numeric', adapterId: 'qq', meta: { ...meta, platformMessageId: 7 } });
  seedAtom(db, { id: 'author', adapterId: 'qq', authorId: 'u', meta: { ...meta, platformMessageId: '8' } });
  seedAtom(db, { id: 'other', adapterId: 'qq', meta: { ...meta, source: 'other', platformMessageId: '9' } });
  seedAtom(db, { id: 'brokenReply', adapterId: 'qq', meta: { ...meta, platformMessageId: '10' } });
  seedAtom(db, { id: 'brokenIn', adapterId: 'qq', messageId: '11' });
  db.exec(`UPDATE atoms SET meta='{"modelUse":' WHERE id IN ('brokenIn','brokenReply')`);
  for (const id of ['7', '8', '9', '10']) expect(veto(db, id)).toBe(false);
  expect(veto(db, '11')).toBe(true);
  seedAtom(db, { id: 'in', adapterId: 'qq', messageId: 'blocked' });
  expect(veto(db, 'blocked')).toBe(false);
  db.exec(`UPDATE atoms SET meta='{"modelUse":null}' WHERE id='in'`);
  expect(veto(db, 'blocked')).toBe(true);
});

it.each([false, true])('propagates recall/edit across persona changes but not instances (indexed=%s)', indexed => {
  const db = fixture(indexed);
  const wall = createPrivacyWall(db);
  for (const kind of ['recall', 'edit'] as const) {
    const reply = `reply-${kind}`;
    const source = { adapterId: 'qq', personaId: 'old' };
    seedAtom(db, { ...source, id: kind, authorId: 'alice', messageId: kind, meta: { origin: 'inbound' } });
    const meta = { platformMessageId: reply, source: 'reply.send', sourceImpulseIds: [kind] };
    seedAtom(db, { ...source, id: reply, meta });
    expect(veto(db, reply)).toBe(false);
    expect(invalidateRecordedSource(db, wall, key, {
      scopeKey: key, platform: 'qq', messageId: kind, senderId: 'alice', kind,
    })).toBe(true);
    seedAtom(db, { id: `new-${kind}`, adapterId: 'qq', personaId: 'new', meta: { ...meta, modelUse: 'uncertain' } });
    db.prepare(`UPDATE atoms SET meta=json_remove(meta,'$.modelUse') WHERE id=?`).run(`new-${kind}`);
    expect(veto(db, kind)).toBe(true);
    expect(veto(db, reply)).toBe(true);
    expect(withheldMessage(db, key, 'qq-alt', reply)).toBe(false);
    expect(withheldMessage(db, 'qq:group:101', 'qq', reply)).toBe(false);
  }
});

it('reuses two fixed statement shapes per connection but never shares the verdict', () => {
  const a = fixture(false), b = fixture(true);
  seedAtom(a, { id: 'a', adapterId: 'qq', messageId: 'm', meta: { modelUse: 'edited' } });
  const prepareA = vi.spyOn(a, 'prepare'), prepareB = vi.spyOn(b, 'prepare');
  for (let i = 0; i < 3; i++) {
    expect(veto(a, 'm')).toBe(true);
    expect(veto(b, 'm')).toBe(false);
    expect(veto(a, String(i))).toBe(false);
  }
  expect(prepareA).toHaveBeenCalledTimes(2);
  expect(prepareB).toHaveBeenCalledTimes(2);
});

it.each([false, true])('uses a three-key lookup before and after ANALYZE (no-addons=%s)', noAddons => {
  const output = execFileSync(process.execPath, [
    ...(noAddons ? ['--no-addons'] : []), 'tests/ledger/quote-index-probe.ts',
  ], { encoding: 'utf8' });
  const result = JSON.parse(output);
  if (noAddons) expect(result.driver).toBe('node:sqlite');
  for (const plan of [result.plan, result.analyzed]) {
    expect(plan).toMatch(/SEARCH atoms USING (?:COVERING )?INDEX idx_atoms_quote_veto .*scope_key=\? AND adapter_id=\? AND <expr>=\?/);
  }
  if (process.env.KENSHIO_QUOTE_BENCH === '1') console.info(output);
});
