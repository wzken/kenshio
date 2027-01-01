import { describe, expect, it } from 'vitest';
import { createDistiller } from '../../src/ledger/distiller.ts';
import { buildFtsQuery } from '../../src/ledger/indexes.ts';
import { createProfileSynthesizer } from '../../src/ledger/profile-synthesizer.ts';
import { resolveMemoryReview } from '../../src/ledger/review-resolution.ts';
import { createLiveHarness, privateEvent } from './live-harness.ts';

const scopeKey = 'qq:private:u1';
const day = 86_400_000;
const viewer = { scopeKey, network: 'qq', chatType: 'private', uid: 'u1' } as const;

function lastChat(h: Awaited<ReturnType<typeof createLiveHarness>>) {
  return h.llm.calls.findLast((request) => request.task === 'chat')!;
}

function lastPrefixHash(h: Awaited<ReturnType<typeof createLiveHarness>>): unknown {
  const row = h.db.prepare<[], { parameters_json: string }>(
    'SELECT parameters_json FROM turn_traces ORDER BY rowid DESC LIMIT 1',
  ).get();
  return JSON.parse(row!.parameters_json).cachePrefixHash;
}

describe('P3 memory through live turns', () => {
  it('recalls an episode in the final prompt by time alone after pruning the inbound evidence', async () => {
    const h = await createLiveHarness({ vector: false });
    try {
      const date = new Date(Date.now() + 8 * 60 * 60_000);
      date.setUTCHours(0, 0, 0, 0);
      const monday = date.getTime() - 8 * 60 * 60_000 - ((date.getUTCDay() + 6) % 7) * day;
      // Start on the previous Monday, even on the exact week boundary.
      const at = monday - 7 * day;
      let now = at + 60_000;
      const distiller = createDistiller({ db: h.db, llm: h.llm.service, now: () => now });
      const lines = ['我带了登山包', '我们走过山谷里的吊桥', '河边认出一群白鹭', '途中记录了四种野花'];
      const evidenceIds = lines.map((content, i) => h.ctx.cognitive.appendUtterance({
        scopeKey, visibility: 'private', content, authorId: 'u1', createdAt: at + i,
        meta: { origin: 'inbound' },
      }).id);
      h.llm.controller.reply = '{}';
      expect((await distiller.distill(scopeKey)).processed).toBe(4);
      now = at + 8 * day;
      const summary = '山谷徒步见到白鹭并观察野花';
      h.llm.controller.reply = summary;
      expect(await distiller.pruneWithEpisodes()).toBe(4);
      const row = h.db.prepare<unknown[], { seq: number; id: string }>(
        "SELECT seq, id FROM atoms WHERE json_extract(meta, '$.category') = 'episode'",
      ).get()!;
      expect(h.db.prepare('SELECT dst_id FROM links WHERE src_id = ? ORDER BY seq').all(row.id))
        .toEqual(evidenceIds.map((dst_id) => ({ dst_id })));
      expect(h.db.prepare("SELECT count(*) AS n FROM atoms WHERE kind = 'utterance' AND is_active = 0").get()).toEqual({ n: 4 });
      const query = '上周发生了什么';
      expect(h.db.prepare('SELECT rowid FROM fts_atoms WHERE fts_atoms MATCH ?').all(buildFtsQuery(query))).toEqual([]);
      expect(h.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'vec_atoms_hot'").get()).toBeUndefined();
      h.llm.controller.reply = '我记得这次徒步。';
      await h.send(privateEvent({ text: query }));
      const userPrompt = lastChat(h).messages.at(-1)?.content;
      expect(userPrompt).toContain(`### 自动工作记忆\n[${row.seq}] 〔历史·非当前〕${summary}`);
    } finally {
      await h.close();
    }
  });

  it('keeps the live cache prefix stable across pending drafts and publishes only the reviewed revision', async () => {
    const h = await createLiveHarness();
    try {
      const now = Date.now();
      const key = 'procedural:rules';
      const initial = '先给结论';
      const proposed = '先给结论并列出三个讨论点';
      const blocks = h.ctx.cognitive.coreBlocks;
      blocks.upsert({ scopeKey, key, visibility: 'private', label: '交互规则', content: initial });
      const claims = Array.from({ length: 5 }, (_, i) => {
        const source = h.ctx.cognitive.appendUtterance({
          scopeKey, visibility: 'private', content: `我明确确认交互规则 ${i}`, authorId: 'u1', createdAt: now,
          meta: { origin: 'inbound' },
        });
        // Historical sources remain eligible for review after leaving the active utterance index.
        h.db.prepare('UPDATE atoms SET is_active = 0 WHERE id = ?').run(source.id);
        return h.ctx.cognitive.appendClaim({
          scopeKey, visibility: 'private', content: `交互规则 ${i}`, subjectKey: `user:u1:interaction-${i}`,
          sourceAtomIds: [source.id], meta: { sourceTrust: 'inbound_private', confidence: 0.9 },
        }).id;
      });
      await h.send(privateEvent({ text: '今天怎么组织讨论？' }));
      const originalPrefix = lastChat(h).systemPrompt;
      const originalHash = lastPrefixHash(h);
      expect(originalHash).toMatch(/^[0-9a-f]{16}$/);
      expect(originalPrefix).toContain(initial);
      const distiller = createDistiller({ db: h.db, llm: h.llm.service, now: () => now });
      const synthesize = createProfileSynthesizer({ db: h.db, llm: h.llm.service, now: () => now,
        budget: distiller.budget, recordUsage: distiller.recordUsage });
      h.llm.controller.reply = JSON.stringify({ [key]: { content: proposed, claimIds: claims } });
      expect(await synthesize()).toBe(1);
      const review = h.db.prepare<[], { id: string; expected_revision: number }>(
        'SELECT id, expected_revision FROM memory_review_queue WHERE status = \'pending\'',
      ).get()!;
      expect(review.expected_revision).toBe(1);
      expect(await synthesize()).toBe(0);
      h.llm.controller.reply = '收到。';
      for (const text of ['然后如何发言？', '可以帮我整理记录吗？']) {
        await h.send(privateEvent({ text }));
        expect(lastChat(h).systemPrompt).toBe(originalPrefix);
        expect(lastPrefixHash(h)).toBe(originalHash);
      }
      expect(resolveMemoryReview(h.db, { id: review.id, caller: viewer, personaId: null, action: 'approve', now })).toBe('approved');
      expect(blocks.get(scopeKey, key)).toMatchObject({ content: proposed, revision: 2, meta: { previousContent: initial } });
      await h.send(privateEvent({ text: '如何准备下一次讨论？' }));
      expect(lastChat(h).systemPrompt).toContain(proposed);
      expect(lastPrefixHash(h)).not.toBe(originalHash);
    } finally {
      await h.close();
    }
  });
});
