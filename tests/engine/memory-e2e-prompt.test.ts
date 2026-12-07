import { afterEach, expect, it, vi } from 'vitest';
import { createDistiller } from '../../src/ledger/distiller.ts';
import { createLiveHarness, privateEvent, type LiveHarness } from './live-harness.ts';

let h: LiveHarness;
afterEach(async () => { await h?.close(); });
const scope = 'qq:private:u1';

it('sends the corrected claim in S3 and preserves the supersession evidence', async () => {
  h = await createLiveHarness();
  const { db, llm } = h;
  const distiller = createDistiller({ db, llm: llm.service });
  async function ingest(text: string, content: string, target?: string) {
    await h.send(privateEvent({ text }));
    const source = db.prepare('SELECT seq FROM atoms WHERE content = ?').get(text) as { seq: number };
    llm.controller.reply = JSON.stringify({
      claims: [{ ref: 'new:1', content, category: 'preference', confidence: 0.95, subjectKey: 'drink', sourceSeqs: [source.seq] }],
      relations: [], supersedes: target ? [{ srcRef: 'new:1', targetAtomId: target }] : [],
    });
    expect(await distiller.distill(scope)).toMatchObject({ ok: true, claims: 1 });
    llm.controller.reply = '收到';
    return db.prepare("SELECT id, seq FROM atoms WHERE kind = 'claim' AND content = ?").get(content) as { id: string; seq: number };
  }
  const old = await ingest('我的饮品偏好是美式咖啡', '饮品偏好为美式咖啡');
  const fresh = await ingest('我现在戒咖啡了，饮品偏好改成乌龙茶', '饮品偏好为乌龙茶', old.id);
  await h.send(privateEvent({ text: '我现在的饮品偏好是什么？' }));
  const request = llm.calls.at(-1)!;
  expect(request.systemPrompt).toBeTruthy();
  const history = request.messages.find((message) => message.role === 'user' && String(message.content).includes('### 近期现场窗'));
  expect(String(history?.content)).toContain('我的饮品偏好是美式咖啡');
  const memory = String(request.messages.at(-1)?.content).split('### 当前刺激')[0];
  expect(memory).toContain(`[${fresh.seq}] 饮品偏好为乌龙茶`);
  expect(memory).not.toContain(`[${old.seq}]`);
  expect(db.prepare("SELECT 1 FROM links WHERE relation = 'SUPERSEDES' AND src_id = ? AND dst_id = ?").get(fresh.id, old.id)).toBeTruthy();
  expect(db.prepare('SELECT is_active FROM atoms WHERE id = ?').pluck().get(old.id)).toBe(0);
});

it('counts the first chat submission, preserves explicit reads, and skips cancellation before chat', async () => {
  h = await createLiveHarness();
  const claim = h.ctx.cognitive.appendClaim({ scopeKey: scope, visibility: 'private', content: '饮品偏好乌龙茶', subjectKey: 'drink' });
  const count = () => { h.access.runOnce(); return h.db.prepare('SELECT access_count FROM atoms WHERE id = ?').pluck().get(claim.id); };
  const controller = new AbortController();
  const recall = h.ctx.recall.recall.bind(h.ctx.recall);
  vi.spyOn(h.ctx.recall, 'recall').mockImplementationOnce((query) => {
    const result = recall(query);
    expect(result.hits.some((hit) => hit.atomId === claim.id)).toBe(true);
    controller.abort();
    return result;
  });
  const event = () => privateEvent({ text: '饮品偏好是什么？' });
  await h.runner.submit(event(), undefined, controller.signal);
  expect(h.llm.calls).toHaveLength(0);
  expect(count()).toBe(0);
  const chat = h.llm.service.chat.bind(h.llm.service);
  vi.spyOn(h.llm.service, 'chat').mockRejectedValueOnce(new Error('context length exceeded')).mockImplementation(chat);
  await h.send(event());
  expect(h.llm.service.chat).toHaveBeenCalledTimes(2);
  expect(count()).toBe(1);
  h.llm.controller.toolCallsQueue.push([{ id: 'recall', name: 'memory_recall', args: { query: '饮品偏好' } }]);
  await h.send(event());
  expect(count()).toBe(3);
});
