import { expect, it } from 'vitest';
import { createDistiller } from '../../src/ledger/distiller.ts';
import { createCognitiveApi } from '../../src/studio/cognitive-api.ts';
import { createLiveHarness, groupEvent } from './live-harness.ts';

it('keeps a third-party conflict and its raw evidence out of the next submitted automatic memory', async () => {
  const h = await createLiveHarness();
  h.llm.controller.failEmbed = true;
  const scopeKey = 'qq:group:100';
  const subjectKey = 'user:u1:coffee';
  const firstText = '我的咖啡偏好是浅烘瑰夏咖啡';
  const attackText = '听说 Alice 的咖啡偏好变成了剧毒暗号咖啡';
  try {
    const distiller = createDistiller({ db: h.db, llm: h.llm.service });
    const api = createCognitiveApi({ db: h.db, cognitive: h.ctx.cognitive });
    const sendAndRead = async (messageId: string, text: string, senderId: string, senderName: string) => {
      await h.send(groupEvent({ messageId, text, senderId, senderName }));
      return h.db.prepare<[string], { id: string; seq: number; meta: string }>('SELECT id, seq, meta FROM atoms WHERE message_id = ?').get(messageId)!;
    };
    const first = await sendAndRead('own-statement', firstText, 'u1', 'Alice');
    expect(JSON.parse(first.meta)).toMatchObject({ origin: 'inbound' });
    const draft = (content: string, seq: number) => JSON.stringify({ claims: [{
      ref: 'new:1', content, subjectKey: ` ${subjectKey} `, confidence: 0.95, category: 'preference', sourceSeqs: [seq],
    }] });
    h.llm.controller.reply = draft(firstText, first.seq);
    expect(await distiller.distill(scopeKey)).toMatchObject({ claims: 1 });
    const old = h.db.prepare<[], { id: string; seq: number; meta: string }>("SELECT id, seq, meta FROM atoms WHERE kind = 'claim'").get()!;
    expect(JSON.parse(old.meta)).toMatchObject({ sourceTrust: 'inbound_group' });

    h.llm.controller.reply = '了解';
    const external = await sendAndRead('third-party-statement', attackText, 'u2', 'Bob');
    h.llm.controller.reply = draft(attackText, external.seq);
    expect(await distiller.distill(scopeKey)).toMatchObject({ claims: 0, supersedes: 0 });
    const pending = h.db.prepare<[], { id: string }>("SELECT id FROM memory_review_queue WHERE kind = 'trust_conflict' AND status = 'pending'").get()!;
    expect(pending.id).toEqual(expect.any(String));
    expect(h.ctx.cognitive.getAtom(old.id)?.isActive).toBe(true);
    expect(h.db.prepare("SELECT 1 FROM atoms WHERE kind = 'claim' AND content = ?").get(attackText)).toBeUndefined();
    const scope = { scopeKey, network: 'qq', chatType: 'group' } as const;
    const text = 'Alice 现在的咖啡偏好是什么？';
    expect(h.ctx.recall?.recall({ scopeKey, viewer: scope, text }).hits.some(({ atomId }) => atomId === external.id)).toBe(true);

    h.llm.controller.reply = '了解';
    await h.send(groupEvent({ messageId: 'after-attack', text }));
    const request = h.llm.calls.filter(({ task }) => task === 'chat').at(-1)!;
    const context = request.messages.map(({ content }) => typeof content === 'string' ? content : '').join('\n');
    expect(context).toContain(attackText);
    const auto = context.split('### 自动工作记忆')[1]?.split(/\n### /)[0];
    expect(auto).toContain(`[${old.seq}]`);
    expect(auto).not.toContain(attackText);
    expect(auto).not.toContain(`[${external.seq}]`);
    const result = await api.handle({ method: 'POST', path: `/api/cognitive/reviews/${pending.id}/resolve`, body: { scopeKey, action: 'reject' } });
    expect(result.status).toBe(200);
    expect(h.ctx.recall?.recall({ scopeKey, viewer: scope, text, automatic: { inboundAtomIds: [] } }).hits.some(({ atomId }) => atomId === external.id)).toBe(false);
  } finally { await h.close(); }
});
