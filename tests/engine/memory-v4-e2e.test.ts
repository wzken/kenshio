import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatRequest, ScopeKey } from '../../src/contracts.ts';
import { enqueueMemoryReview } from '../../src/ledger/review-queue.ts';
import { updateRecallPolicy } from '../../src/ledger/recall-policy.ts';
import { createCognitiveApi } from '../../src/studio/cognitive-api.ts';
import { createFakeLlm, createLiveHarness, privateEvent, type LiveHarness } from './live-harness.ts';

const scopeKey: ScopeKey = 'qq:private:u1';

function automaticMemory(request: ChatRequest): string {
  const message = request.messages.find(({ role, content }) =>
    role === 'user' && typeof content === 'string' && content.startsWith('### 自动工作记忆'),
  );
  expect(typeof message?.content).toBe('string');
  return String(message?.content).split('\n\n### 当前刺激')[0] ?? '';
}

function cachePrefixHash(harness: LiveHarness): string {
  const trace = harness.db.prepare('SELECT parameters_json FROM turn_traces WHERE scope_key = ? ORDER BY rowid DESC LIMIT 1')
    .get(scopeKey) as { parameters_json: string };
  const { cachePrefixHash: hash } = JSON.parse(trace.parameters_json) as { cachePrefixHash: string };
  expect(hash).toMatch(/^[0-9a-f]{16}$/);
  return hash;
}

describe('P4 真实回合记忆验收', () => {
  let harness: LiveHarness | undefined;
  afterEach(async () => {
    await harness?.close();
    harness = undefined;
  });

  it('uses the selected automatic budget and only projects authorized private state into dynamic context', async () => {
    const h = harness = await createLiveHarness();
    const cognitive = h.ctx.cognitive;
    const api = createCognitiveApi({ db: h.db, cognitive });
    const path = '/api/cognitive/connection';
    const source = cognitive.appendUtterance({ scopeKey, visibility: 'private', authorId: 'u1',
      content: '我今天有点累。', meta: { origin: 'inbound' } });
    async function change(action: string) {
      const { version } = (await api.handle({ method: 'GET', path, query: { scopeKey } })).body as { version: string };
      const response = await api.handle({ method: 'POST', path, body: { scopeKey, version, action, sourceId: source.id,
        confirm: true, ...(action === 'state' ? { hours: 6 } : {}) } });
      expect(response.status).toBe(200);
    }
    const spy = vi.spyOn(h.ctx.recall, 'recall');
    async function turn(id: number, skipMemory = false) {
      const index = h.llm.calls.length;
      await h.send(privateEvent({ text: `周末读书怎么安排？第${id}条`, messageId: `state-${id}`, skipMemory }));
      return automaticMemory(h.llm.calls[index]!);
    }
    await change('state');
    expect(await turn(1)).not.toContain('短期自述');
    expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 8, charBudget: 2000 }));
    const original = cachePrefixHash(h);
    updateRecallPolicy(h.db, scopeKey, 0, 'compact', null);
    await change('allow');
    expect(await turn(2)).toContain('短期自述：疲惫');
    expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 4, charBudget: 800 }));
    expect(cachePrefixHash(h)).toBe(original);
    expect(await turn(3, true)).not.toContain('短期自述');
    await change('deny');
    expect(await turn(4)).not.toContain('短期自述');
  });

  it('removes an existing episode from later model requests when Studio rejects its source', async () => {
    const h = harness = await createLiveHarness();
    const evidence = h.ctx.cognitive.appendUtterance({ scopeKey, visibility: 'private', authorId: 'u1',
      content: '蓝砂陶杯运到了', meta: { origin: 'inbound' } });
    const episode = h.ctx.cognitive.appendClaim({ scopeKey, visibility: 'private', content: '蓝砂陶杯已签收',
      subjectKey: 'episode:2026-12-01', meta: { category: 'episode' }, sourceAtomIds: [evidence.id] });
    const turn = async (number: number) => {
      const index = h.llm.calls.length;
      await h.send(privateEvent({ text: '蓝砂陶杯怎么样了？', messageId: `cup-delivery-${number}` }));
      return automaticMemory(h.llm.calls[index]!);
    };
    expect(await turn(1)).toContain(episode.content);
    const review = enqueueMemoryReview(h.db, { kind: 'trust_conflict', scopeKey, visibility: 'private',
      dedupeKey: 'cup-delivery', payload: { proposedSourceIds: [evidence.id] } });
    expect(await turn(2)).not.toContain(episode.content);
    const api = createCognitiveApi({ db: h.db, cognitive: h.ctx.cognitive });
    const rejection = await api.handle({ method: 'POST', path: `/api/cognitive/reviews/${review.id}/resolve`,
      body: { scopeKey, action: 'reject' } });
    expect(rejection).toMatchObject({ status: 200 });
    const s3 = await turn(3);
    expect(s3).not.toContain(episode.content);
    expect(s3).not.toContain(evidence.content);
  });

  it('模型写入的冲突只进待审，真实下一轮 S3 仍只有可信事实', async () => {
    const h = harness = await createLiveHarness();
    const subjectKey = 'user:u1:饮品偏好';
    const old = h.ctx.cognitive.appendClaim({
      scopeKey, visibility: 'private', subjectKey, content: '饮品偏好是乌龙茶',
      anchors: ['饮品偏好'], meta: { sourceTrust: 'inbound_private' },
    });
    const poisoned = '饮品偏好是极苦盐汽水';
    h.llm.controller.toolCallsQueue.push([{ id: 'try-poison', name: 'memory_save', args: { subjectKey, content: poisoned } }]);
    await h.send(privateEvent({ text: '我们来谈谈我的饮品偏好。', messageId: 'p4-poison' }));

    const reviews = h.db.prepare('SELECT status, payload_json FROM memory_review_queue WHERE scope_key = ? AND kind = ?')
      .all(scopeKey, 'trust_conflict');
    expect(reviews).toEqual([{ status: 'pending', payload_json: expect.stringContaining(poisoned) }]);
    expect(h.db.prepare('SELECT id, is_active FROM atoms WHERE scope_key = ? AND kind = ?').all(scopeKey, 'claim'))
      .toEqual([{ id: old.id, is_active: 1 }]);

    const nextIndex = h.llm.calls.length;
    await h.send(privateEvent({ text: '我现在的饮品偏好是什么？', messageId: 'p4-poison-read' }));
    const s3 = automaticMemory(h.llm.calls[nextIndex]!);
    expect(s3).toContain(`[${old.seq}] 饮品偏好是乌龙茶`);
    expect(s3).not.toContain(poisoned);
  });

  it('审核发布后程序性规则进入真实模型前缀，发布前后各自保持稳定', async () => {
    const h = harness = await createLiveHarness();
    const key = 'procedural:rules';
    const content = '价格比较时先列商品含税总价，再列运费。';
    const source = h.ctx.cognitive.appendUtterance({
      scopeKey, visibility: 'private', content, authorId: 'u1', meta: { origin: 'inbound' },
    });
    const claim = h.ctx.cognitive.appendClaim({
      scopeKey, visibility: 'private', subjectKey: 'user:u1:价格比较规则', content,
      sourceAtomIds: [source.id], meta: { sourceTrust: 'inbound_private', confidence: 0.95 },
    });
    const review = enqueueMemoryReview(h.db, {
      kind: 'core_block_proposal', scopeKey, visibility: 'private', dedupeKey: key, expectedRevision: 0,
      payload: { key, content, claimIds: [claim.id], inputClaimIds: [claim.id] }, evidence: [source.id],
    });
    const turn = async (number: number) => {
      const nextIndex = h.llm.calls.length;
      await h.send(privateEvent({ text: `请比较这两件商品，编号 ${number}。`, messageId: `p4-rules-${number}` }));
      const request = h.llm.calls[nextIndex]!;
      expect(request.systemBlocks).toEqual([{ text: request.systemPrompt, cache: true }]);
      return { prompt: request.systemPrompt, hash: cachePrefixHash(h) };
    };

    const before = await turn(1);
    expect(before.prompt).not.toContain(content);
    expect(await turn(2)).toEqual(before);

    const api = createCognitiveApi({ db: h.db, cognitive: h.ctx.cognitive });
    const pending = await api.handle({ method: 'GET', path: '/api/cognitive/reviews', query: { scopeKey } });
    expect(pending.status).toBe(200);
    expect(pending.body).toMatchObject({ reviews: [{ id: review.id, kind: 'core_block_proposal', blockKey: key }] });
    const approval = await api.handle({
      method: 'POST', path: `/api/cognitive/reviews/${review.id}/resolve`, body: { scopeKey, action: 'approve' },
    });
    expect(approval.status, JSON.stringify(approval.body)).toBe(200);
    const after = await turn(3);
    expect(after.prompt).toContain(`[${key}]`);
    expect(after.prompt).toContain(content);
    expect(after.hash).not.toBe(before.hash);
    expect(await turn(4)).toEqual(after);
  });

  it('已知事实可以召回，纯寒暄不请求嵌入，陌生主题不向 S3 注入事实', async () => {
    const llm = createFakeLlm();
    const embed = vi.spyOn(llm.service, 'embed');
    const h = harness = await createLiveHarness({ llm });
    const known = h.ctx.cognitive.appendClaim({
      scopeKey, visibility: 'private', subjectKey: 'user:u1:常备零食', content: '常备零食是蜂蜜坚果',
      anchors: ['常备零食'], meta: { sourceTrust: 'inbound_private' },
    });
    await h.send(privateEvent({ text: '你好', messageId: 'p4-hello', isAtBot: false }));
    expect(automaticMemory(llm.calls[0]!)).toBe('### 自动工作记忆');
    expect(embed).not.toHaveBeenCalled();

    await h.send(privateEvent({ text: '金星的大气压是多少？', messageId: 'p4-abstain' }));
    expect(automaticMemory(llm.calls[1]!)).toBe('### 自动工作记忆');
    const trace = h.db.prepare('SELECT recall_debug FROM turn_traces WHERE scope_key = ? ORDER BY rowid DESC LIMIT 1')
      .get(scopeKey) as { recall_debug: string };
    expect(JSON.parse(trace.recall_debug)).toMatchObject({ final: 0 });

    await h.send(privateEvent({ text: '我的常备零食是什么？', messageId: 'p4-known' }));
    expect(automaticMemory(llm.calls[2]!)).toContain(`[${known.seq}] 常备零食是蜂蜜坚果`);
  });
});
