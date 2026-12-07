import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { describe, expect, it, vi } from 'vitest';
import { startAccessLifecycle } from '../../src/ledger/access-lifecycle.ts';
import { startEmbeddingBackfill } from '../../src/ledger/embedding-backfill.ts';
import { indexAtomFts } from '../../src/ledger/indexes.ts';
import { createRecallService } from '../../src/ledger/recall.ts';
import { openLedgerDb, openVectorLedgerDb, seedAtom, type TestDb } from './ledger-test-utils.ts';

const now = 20 * 24 * 60 * 60_000;
const vector = new Float32Array([1, 0, 0, 0]);

function seedTemporaryClaim(db: TestDb, id: string, expiresAt: number, meta: string): number {
  const { lastInsertRowid } = db.prepare(`
    INSERT INTO atoms (id, kind, scope_key, visibility, content, subject_key, created_at, expires_at, meta)
    VALUES (?, 'claim', 'qq:group:100', 'group_shared', '金鱼喂食提醒', '临时提醒', 1, ?, ?)
  `).run(id, expiresAt, meta);
  const seq = Number(lastInsertRowid);
  indexAtomFts(db, { seq, content: '金鱼喂食提醒' });
  return seq;
}

function metadata(db: TestDb, seq: number): unknown {
  const raw = db.prepare<[number], string>('SELECT meta FROM atoms WHERE seq = ?').pluck().get(seq);
  return raw === undefined ? undefined : JSON.parse(raw);
}

describe('claim lifecycle', () => {
  it('cools dormant permanent claims, promotes explicit hits and drains on stop', () => {
    const db = openVectorLedgerDb();
    const life = startAccessLifecycle({ db, now: () => now });
    try {
      const dormant = seedAtom(db, { id: 'dormant', kind: 'claim', subjectKey: 'test', createdAt: 1 });
      const recent = seedAtom(db, { id: 'recent', kind: 'claim', subjectKey: 'test', createdAt: now });
      const insert = db.prepare('INSERT INTO vec_atoms_hot(rowid, embedding) VALUES (CAST(? AS INTEGER), ?)');
      insert.run(dormant, Buffer.from(vector.buffer));
      insert.run(recent, Buffer.from(vector.buffer));
      expect(life.runOnce()).toBe(1);
      expect(db.prepare('SELECT rowid FROM vec_atoms_cold').pluck().all()).toEqual([dormant]);
      life.record(['dormant', 'dormant']);
      expect(db.prepare('SELECT access_count FROM atoms WHERE seq = ?').pluck().get(dormant)).toBe(0);
      life.record(['dormant']);
      life.stop();
      expect(db.prepare('SELECT access_count, last_access_at FROM atoms WHERE seq = ?').get(dormant)).toEqual({ access_count: 2, last_access_at: now });
      expect(db.prepare('SELECT rowid FROM vec_atoms_hot ORDER BY rowid').pluck().all()).toEqual([dormant, recent]);
      expect(db.prepare('SELECT rowid FROM vec_atoms_cold').pluck().all()).toEqual([]);
      life.record(['recent']);
      expect(db.prepare('SELECT access_count FROM atoms WHERE seq = ?').pluck().get(recent)).toBe(0);
    } finally {
      life.stop();
      db.close();
    }
  });

  it('sweeps up to 64 expired FTS rows per pass and normalizes malformed metadata without deleting claims', () => {
    const db = openLedgerDb();
    const life = startAccessLifecycle({ db, now: () => now });
    try {
      const expired = ['{"origin":"fixture"}', 'malformed', '[]', '42', 'null', '{"expiredFtsCleaned":true}']
        .map((meta, index) => seedTemporaryClaim(db, `expired-${index}`, now, meta));
      for (let index = expired.length; index < 64; index += 1) {
        expired.push(seedTemporaryClaim(db, `expired-${index}`, now, '{}'));
      }
      const nextBatch = seedTemporaryClaim(db, 'next-batch', now, '{}');
      const unexpired = seedTemporaryClaim(db, 'unexpired', now + 1, '{}');
      const indexed = () => db.prepare('SELECT rowid FROM fts_atoms ORDER BY rowid').pluck().all();
      const recall = createRecallService(db);
      const scopeKey = 'qq:group:100';
      expect(indexed()).toEqual([...expired, nextBatch, unexpired]);
      expect(recall.recall({ scopeKey, viewer: { scopeKey, network: 'qq', chatType: 'group', now }, text: '喂食提醒' })
        .hits.map(({ seq }) => seq)).toEqual([unexpired]);

      life.runOnce();
      expect(indexed()).toEqual([nextBatch, unexpired]);
      expect(metadata(db, expired[0]!)).toEqual({ origin: 'fixture', expiredFtsCleaned: 1 });
      for (const seq of expired.slice(1)) expect(metadata(db, seq)).toEqual({ expiredFtsCleaned: 1 });
      life.runOnce();
      expect(indexed()).toEqual([unexpired]);
      expect(metadata(db, nextBatch)).toEqual({ expiredFtsCleaned: 1 });
      expect(metadata(db, unexpired)).toEqual({});
    } finally {
      life.stop();
      db.close();
    }
  });

  it.each(['available', 'unloaded'] as const)('sweeps expired FTS and vector rows with sqlite-vec %s', (mode) => {
    const source = openVectorLedgerDb();
    const hot = seedTemporaryClaim(source, 'hot-expired', now, '{}');
    const cold = seedTemporaryClaim(source, 'cold-expired', now, '{}');
    const active = seedAtom(source, { id: 'active', kind: 'claim', subjectKey: 'test', createdAt: 1 });
    source.prepare('INSERT INTO vec_atoms_hot(rowid, embedding) VALUES (CAST(? AS INTEGER), ?)')
      .run(hot, Buffer.from(vector.buffer));
    const insertCold = source.prepare('INSERT INTO vec_atoms_cold(rowid, embedding) VALUES (CAST(? AS INTEGER), ?)');
    insertCold.run(cold, Buffer.from(vector.buffer));
    insertCold.run(active, Buffer.from(vector.buffer));
    const db = mode === 'unloaded' ? new Database(source.serialize()) : source;
    const warn = vi.fn();
    const life = startAccessLifecycle({ db, now: () => now, log: { warn } });
    try {
      life.record(['active', 'hot-expired']);
      life.runOnce();
      expect(db.prepare('SELECT rowid FROM fts_atoms').pluck().all()).toEqual([]);
      expect(db.prepare('SELECT access_count FROM atoms WHERE seq = ?').pluck().get(active)).toBe(1);
      expect(db.prepare('SELECT access_count FROM atoms WHERE seq = ?').pluck().get(hot)).toBe(0);
      if (mode === 'unloaded') {
        expect(warn).toHaveBeenCalledWith('记忆向量索引不可用', expect.objectContaining({ message: 'no such module: vec0' }));
        expect(metadata(db, hot)).toEqual({ expiredFtsCleaned: 1 });
        expect(metadata(db, cold)).toEqual({ expiredFtsCleaned: 1 });
        sqliteVec.load(db);
        expect(db.prepare('SELECT rowid FROM vec_atoms_hot').pluck().all()).toEqual([hot]);
        expect(db.prepare('SELECT rowid FROM vec_atoms_cold ORDER BY rowid').pluck().all()).toEqual([cold, active]);
        life.runOnce();
      }
      expect(metadata(db, hot)).toEqual({ expiredFtsCleaned: 1, expiredVecCleaned: 1 });
      expect(metadata(db, cold)).toEqual({ expiredFtsCleaned: 1, expiredVecCleaned: 1 });
      expect(db.prepare('SELECT rowid FROM vec_atoms_hot').pluck().all()).toEqual(mode === 'available' ? [active] : []);
      expect(db.prepare('SELECT rowid FROM vec_atoms_cold').pluck().all()).toEqual(mode === 'available' ? [] : [active]);
    } finally {
      life.stop();
      if (db !== source) db.close();
      source.close();
    }
  });

  it('never re-embeds a cold claim', async () => {
    const db = openVectorLedgerDb();
    const embed = vi.fn(async (texts: string[]) => texts.map(() => vector));
    const runner = startEmbeddingBackfill({ db, now: () => now, embed });
    try {
      const dormant = seedAtom(db, { id: 'cold', kind: 'claim', subjectKey: 'test', createdAt: 1 });
      const fresh = seedAtom(db, { id: 'fresh', kind: 'claim', subjectKey: 'test', createdAt: now });
      db.prepare('INSERT INTO vec_atoms_cold(rowid, embedding) VALUES (CAST(? AS INTEGER), ?)')
        .run(dormant, Buffer.from(vector.buffer));
      expect(await runner.runOnce()).toBe(1);
      expect(db.prepare('SELECT rowid FROM vec_atoms_hot').pluck().all()).toEqual([fresh]);
      expect(await runner.runOnce()).toBe(0);
      expect(embed).toHaveBeenCalledTimes(1);
    } finally {
      await runner.stop();
      db.close();
    }
  });
});
