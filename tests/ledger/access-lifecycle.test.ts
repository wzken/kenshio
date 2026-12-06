import { describe, expect, it, vi } from 'vitest';
import { startAccessLifecycle } from '../../src/ledger/access-lifecycle.ts';
import { startEmbeddingBackfill } from '../../src/ledger/embedding-backfill.ts';
import { openVectorLedgerDb, seedAtom } from './ledger-test-utils.ts';

const now = 20 * 24 * 60 * 60_000;
const vector = new Float32Array([1, 0, 0, 0]);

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
