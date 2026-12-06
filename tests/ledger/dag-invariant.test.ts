import { describe, expect, it } from 'vitest';
import { openLedgerDb, seedAtom } from './ledger-test-utils.ts';

describe('SUPERSEDES finite-state model', () => {
  it('checks every edge transition on every four-claim DAG admitted by insertion order', () => {
    const db = openLedgerDb();
    const nodes = [1, 2, 3, 4];
    const pairs = nodes.flatMap((src) => nodes.map((dst) => ({ src, dst })));
    const edges = pairs.filter(({ src, dst }) => src > dst);
    const scope = 'qq:group:100';
    try {
      for (const id of nodes) seedAtom(db, { id: String(id), kind: 'claim', subjectKey: 'same', scopeKey: scope });
      const insert = db.prepare(`INSERT INTO links (src_id, dst_id, relation, scope_key, visibility, created_at)
        VALUES (?, ?, 'SUPERSEDES', ?, 'group_shared', 1)`);
      const remove = db.prepare("DELETE FROM links WHERE relation = 'SUPERSEDES' AND src_id = ? AND dst_id = ?");
      const snapshot = db.prepare('SELECT is_active AS active FROM atoms ORDER BY seq').pluck();
      const withRollback = (run: () => void) => {
        db.exec('SAVEPOINT model_step');
        try { run(); } finally { db.exec('ROLLBACK TO model_step; RELEASE model_step'); }
      };

      for (let mask = 0; mask < 2 ** edges.length; mask += 1) {
        const present = edges.filter((_, index) => (mask & (1 << index)) !== 0);
        const checkActivity = (expected: readonly { dst: number }[]) => {
          expect(snapshot.all(), `mask=${mask}`).toEqual(nodes.map((id) => Number(!expected.some(({ dst }) => dst === id))));
        };
        withRollback(() => {
          for (const { src, dst } of present) insert.run(String(src), String(dst), scope);
          checkActivity(present);
          for (const edge of pairs) {
            const { src, dst } = edge;
            const hasEdge = present.some((entry) => entry.src === src && entry.dst === dst);
            withRollback(() => {
              if (!hasEdge && src > dst) {
                insert.run(String(src), String(dst), scope);
                checkActivity([...present, edge]);
              } else {
                expect(() => insert.run(String(src), String(dst), scope), `mask=${mask}, ${src} → ${dst}`).toThrow();
                checkActivity(present);
              }
            });
            withRollback(() => {
              remove.run(String(src), String(dst));
              checkActivity(present.filter((entry) => entry.src !== src || entry.dst !== dst));
            });
          }
        });
      }
    } finally {
      db.close();
    }
  });

  it('keeps the topological rank immutable after insertion', () => {
    const db = openLedgerDb();
    try {
      seedAtom(db, { id: 'claim', kind: 'claim', subjectKey: 'topic' });
      for (const column of ['seq', 'rowid', '_rowid_', 'oid']) {
        expect(() => db.prepare(`UPDATE atoms SET ${column} = ? WHERE id = ?`).run(2, 'claim')).toThrow(/append-only/);
      }
    } finally {
      db.close();
    }
  });
});
