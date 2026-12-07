import { expect, it } from 'vitest';
import type { ScopeKey } from '../../src/contracts.ts';
import { createDistiller } from '../../src/ledger/distiller.ts';
import { claimMediaForSources } from '../../src/ledger/claim-media.ts';
import { createCognitiveApi } from '../../src/studio/cognitive-api.ts';
import { createLiveHarness, groupEvent } from './live-harness.ts';

const scopeKey = 'qq:group:100';
const otherScope = 'qq:group:200';
const attachedContent = '蓝鲸观测计划的图表已经存档';
const image = (suffix: number) => ({
  data: Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, suffix]),
  mime: 'image/png',
});

it('links real duplicate and multi-attachment inbound evidence to a claim and scopes media metadata by SHA and conversation', async () => {
  const h = await createLiveHarness({ visionEnricher: async () => ({ caption: '本群观测图' }) });
  try {
    await h.send(groupEvent({ messageId: 'media-first', text: '本群收到这张图', images: [image(1)] }));
    await h.send(groupEvent({ messageId: 'media-second', text: attachedContent, images: [image(1), image(2)] }));
    const [first, second] = h.db.prepare<[], { seq: number; id: string; media_sha256: string; meta: string }>(`
      SELECT seq, id, media_sha256, meta FROM atoms WHERE message_id IN ('media-first', 'media-second') ORDER BY seq
    `).all();
    expect(first?.media_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(second?.media_sha256).toBe(first?.media_sha256);
    if (!first || !second) throw new Error('inbound evidence missing');
    const shas: string[] = JSON.parse(second.meta).inboundMediaShas;
    expect(shas).toEqual([first.media_sha256, expect.any(String)]);
    expect(new Set(shas).size).toBe(2);
    expect(h.media.get(first.media_sha256, scopeKey)?.sourceAtomId).toBe(first.id);
    expect(claimMediaForSources(h.db, { scopeKey: otherScope, visibility: 'group_shared' }, [second.id])).toEqual({ relatedMediaShas: [] });

    await h.media.put({
      ...image(1), ext: 'png', role: 'ephemeral', scopeKey: otherScope, visibility: 'group_shared', caption: '别群专属图注',
    });
    h.llm.controller.reply = JSON.stringify({ claims: [{
      ref: 'new:1', content: attachedContent, subjectKey: '观测计划', category: 'project_fact', confidence: 0.95,
      sourceSeqs: [second.seq],
    }] });
    const distiller = createDistiller({ db: h.db, llm: h.llm.service });
    expect(await distiller.distill(scopeKey)).toMatchObject({ claims: 1 });
    const claim = h.db.prepare<[], { id: string; seq: number; media_sha256: string; meta: string }>(`
      SELECT id, seq, media_sha256, meta FROM atoms WHERE kind = 'claim' AND subject_key = '观测计划'
    `).get();
    expect(claim).toMatchObject({ media_sha256: first.media_sha256 });
    if (!claim) throw new Error('distilled media claim missing');
    expect(JSON.parse(claim.meta)).toMatchObject({ relatedMediaShas: shas });

    const recall = (scope: ScopeKey) => h.ctx.recall!.recall({
      scopeKey: scope, viewer: { scopeKey: scope, network: 'qq', chatType: 'group' }, text: '蓝鲸观测计划',
    });
    expect(recall(scopeKey).hits.find(({ seq }) => seq === claim.seq)?.enrichedText)
      .toContain(`[关联媒体: ${first.media_sha256.slice(0, 8)} 本群观测图]`);
    expect(recall(scopeKey).text).not.toContain('别群专属图注');
    expect(recall(otherScope).hits.some(({ seq }) => seq === claim.seq)).toBe(false);

    const api = createCognitiveApi({ db: h.db, cognitive: h.ctx.cognitive });
    const graph = () => api.handle({ method: 'GET', path: '/api/cognitive/graph', query: { scopeKey } });
    expect((await graph()).body).toMatchObject({ nodes: expect.arrayContaining([
      expect.objectContaining({ id: claim.id, mediaSha256: first.media_sha256 }),
    ]) });
    h.db.prepare('DELETE FROM media_assets WHERE sha256 = ? AND scope_key = ?').run(first.media_sha256, scopeKey);
    expect(recall(scopeKey).hits.find(({ seq }) => seq === claim.seq)?.enrichedText).not.toContain(first.media_sha256.slice(0, 8));
    expect(JSON.stringify((await graph()).body)).not.toContain(first.media_sha256);
    expect(h.media.get(first.media_sha256, otherScope)?.caption).toBe('别群专属图注');
  } finally {
    await h.close();
  }
});
