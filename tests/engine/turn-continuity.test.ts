import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createLiveHarness, groupEvent, privateEvent, type LiveHarnessOptions } from './live-harness.ts';
import { runReasonLoop } from '../../src/engine/reason-loop.ts';
import { learnableAtomSql } from '../../src/ledger/learning-policy.ts';
import { createRecentHistoryService } from '../../src/ledger/recent-history.ts';
import { recoverInterruptedTurns } from '../../src/ledger/schema.ts';
import { readMemoryEvidence } from '../../src/ledger/evidence.ts';
import { settleInputs } from '../../src/ledger/turn-continuity.ts';
import { personaLearningWindow } from '../../src/ledger/persona-learning-window.ts';
import { socialAffect, type SocialLine } from '../../src/ledger/social-affect.ts';
import { openLedgerDb, seedAtom } from '../ledger/ledger-test-utils.ts';

const scopeKey = 'qq:group:100';
const viewer = { scopeKey, network: 'qq', chatType: 'group' } as const;
const notice = { platform: 'onebot', scopeKey, messageId: 'withdraw-1', senderId: 'u1', kind: 'recall' } as const;
const refusal = (filterStage?: string) => Object.assign(new Error('sensitive supplier diagnostic'), { code: 'CONTENT_FILTER', filterStage });
async function boot(options: LiveHarnessOptions = {}) {
  const h = await createLiveHarness(options);
  onTestFinished(() => h.close());
  return h;
}

describe('model-facing continuity', () => {
  it.each(['input', 'unknown', 'output'])('stops instead of resubmitting a %s-filtered query vector to chat', async stage => {
    const h = await boot();
    const embed = vi.spyOn(h.llm.service, 'embed').mockRejectedValueOnce(refusal(stage));
    await h.send(privateEvent({ text: '登山行程 VECTOR_ORIGINAL', messageId: 'vector-1' }));
    expect(embed).toHaveBeenCalledOnce();
    expect(h.llm.calls).toHaveLength(0);
    expect(JSON.stringify(h.delivered)).not.toMatch(/VECTOR_ORIGINAL|supplier/);
    expect(JSON.stringify(h.db.prepare('SELECT * FROM turn_traces').all())).not.toMatch(/VECTOR_ORIGINAL|supplier/);
    await h.send(privateEvent({ text: '请介绍两种乐器' }));
    expect(h.llm.calls).toHaveLength(1);
    expect(JSON.stringify(h.llm.calls[0]?.messages).includes('VECTOR_ORIGINAL')).toBe(stage === 'output');
  });

  it('uses a verified turn for style evidence, then removes both sides on native recall', async () => {
    const h = await boot();
    await h.send(groupEvent({ text: '我们聊聊月亮', messageId: notice.messageId }));
    const source = { adapterId: 'onebot', authorId: 'u1', messageId: notice.messageId };
    const capture = personaLearningWindow(h.db, h.ctx.cognitive, scopeKey, source);
    expect(capture?.lines).toHaveLength(1);
    const ids = { atomIds: capture!.lines.map(line => line.id) };
    expect(personaLearningWindow(h.db, h.ctx.cognitive, scopeKey, ids)?.lines).toHaveLength(2);
    expect(personaLearningWindow(h.db, h.ctx.cognitive, 'qq:private:u1', ids)).toBeUndefined();
    expect(personaLearningWindow(h.db, h.ctx.cognitive, scopeKey, { ...source, authorId: 'u2' })?.lines).toEqual([]);
    expect(h.ingress.invalidateSource!(notice)).toBe(true);
    expect(personaLearningWindow(h.db, h.ctx.cognitive, scopeKey, ids)?.lines).toEqual([]);
  });

  it('does not carry a first-person tone through a quote, another speaker or recovery', () => {
    const now = Date.now();
    const line: SocialLine = { id: 'm', impulse: 'm', sender: 'u1', message: '1', addressed: 1, text: '我有点累',
      at: now - 5000, tier: null, feedback: null, deliveredAt: null, question: 0, replyTo: null };
    expect(socialAffect([line], 'u1', now, '嗯').toneCue).toBe('gentle');
    expect(socialAffect([line], 'u2', now, '嗯').toneCue).toBeUndefined();
    expect(socialAffect([{ ...line, replyTo: '2' }], 'u1', now, '嗯').toneCue).toBeUndefined();
    expect(socialAffect([line], 'u1', now, '我好多了').toneCue).toBeUndefined();
    expect(socialAffect([line], 'u1', now + 3600_000, '嗯').toneCue).toBeUndefined();
  });

  it.each(['input', 'unknown', undefined])('isolates refusal %s without mutating the record, prefix or another sender', async stage => {
    const h = await boot();
    await h.send(groupEvent({ text: '之前讨论过园艺', messageId: 'earlier' }));
    const prefix = h.runner.lastStablePrefix(scopeKey);
    const chat = vi.spyOn(h.llm.service, 'chat').mockRejectedValueOnce(refusal(stage));
    await h.send(groupEvent({ text: '临时标记ALPHA', messageId: 'bad' }));
    expect(chat).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(h.delivered.at(-1))).not.toMatch(/ALPHA|diagnostic/);
    const row = h.db.prepare(`SELECT a.content, json_extract(a.meta,'$.modelUse') AS state,
      ${learnableAtomSql('a')} AS learn FROM atoms a WHERE message_id='bad'`).get();
    expect(row).toMatchObject({ content: '临时标记ALPHA', state: 'uncertain', learn: 0 });
    expect(JSON.stringify(h.db.prepare("SELECT * FROM turn_traces WHERE outcome='failed'").all())).not.toMatch(/ALPHA|diagnostic/);
    await h.send(groupEvent({ text: '先前讨论什么？', senderId: 'u2' }));
    const other = JSON.stringify(h.llm.calls.at(-1)?.messages);
    expect(other).toContain('园艺');
    expect(other).not.toContain('ALPHA');
    await h.send(groupEvent({ text: '下一句话还能聊天吗？', messageId: 'fresh' }));
    const next = JSON.stringify(h.llm.calls.at(-1)?.messages);
    expect(next).toContain('下一句话');
    expect(next).not.toMatch(/ALPHA|园艺/);
    expect(h.runner.lastStablePrefix(scopeKey)).toBe(prefix);
    await h.send(groupEvent({ text: '继续聊', quoted: { messageId: 'bad', text: '临时标记ALPHA' }, replyToId: 'bad' }));
    expect(h.referenceCalls.reply).toBe(0);
    expect(JSON.stringify(h.llm.calls.at(-1)?.messages)).not.toContain('ALPHA');
    expect(JSON.stringify(h.llm.calls.at(-1)?.messages)).toContain('下一句话');
  });

  it.each(['output', 'network'])('does not erase user text after %s failure', async kind => {
    const h = await boot();
    vi.spyOn(h.llm.service, 'chat').mockRejectedValueOnce(kind === 'output' ? refusal('output') : new Error('connection lost'));
    await h.send(privateEvent({ text: '明天去书店BETA' }));
    await h.send(privateEvent({ text: '好的' }));
    expect(JSON.stringify(h.llm.calls.at(-1)?.messages)).toContain('BETA');
  });

  it('holds unconfirmed input before the first request and releases it only on settlement', async () => {
    const h = await boot();
    const entry = Promise.withResolvers<void>(), finish = Promise.withResolvers<{ text: string }>();
    vi.spyOn(h.llm.service, 'chat').mockImplementationOnce(async () => { entry.resolve(); return finish.promise; });
    const sending = h.send(groupEvent({ text: '新的讨论', messageId: 'wait' }));
    await entry.promise;
    const eligible = () => h.db.prepare(`SELECT ${learnableAtomSql('a')} FROM atoms a WHERE message_id='wait'`).pluck().get();
    expect(eligible()).toBe(0);
    finish.resolve({ text: '知道了' });
    await sending;
    expect(eligible()).toBe(1);
  });

  it('revokes only the native scoped source, its own reply and derived claims, never deleting atoms', async () => {
    const h = await boot();
    h.llm.controller.reply = '来源回答DELTA';
    await h.send(groupEvent({ text: '测试原话GAMMA', messageId: notice.messageId }));
    const original = h.db.prepare('SELECT id FROM atoms WHERE message_id=?').pluck().get(notice.messageId) as string;
    const claim = h.ctx.cognitive.appendClaim({ scopeKey, visibility: 'group_shared', sourceAtomIds: [original], content: '派生GAMMA', subjectKey: 'topic' });
    for (const bad of [{ senderId: 'u2' }, { threadId: '7' }, { scopeKey: 'qq:group:200' as const }, { platform: 'telegram' }, { kind: 'edit' as const }]) {
      expect(h.ingress.invalidateSource!({ ...notice, ...bad })).toBe(false);
    }
    expect(h.ingress.invalidateSource!(notice)).toBe(true);
    expect(h.db.prepare(`SELECT COUNT(*) FROM atoms WHERE json_extract(meta,'$.modelUse')='recalled'`).pluck().get()).toBe(3);
    expect(readMemoryEvidence(h.db, h.ctx.cognitive.privacy, { atomId: claim.id, viewer })).toBe('not_found');
    expect(() => h.ctx.cognitive.appendClaim({ scopeKey, visibility: 'group_shared', sourceAtomIds: [original], content: '复制GAMMA', subjectKey: 'copy' })).toThrow(/来源/);
    h.llm.controller.reply = '继续';
    await h.send(groupEvent({ text: '聊点别的' }));
    expect(JSON.stringify(h.llm.calls.at(-1)?.messages)).not.toMatch(/GAMMA|DELTA/);
  });

  it('aborts a running turn on recall and does not reopen it on late resolution', async () => {
    const h = await boot();
    const entry = Promise.withResolvers<void>(), finish = Promise.withResolvers<{ text: string }>();
    vi.spyOn(h.llm.service, 'chat').mockImplementationOnce(async () => { entry.resolve(); return finish.promise; });
    const sending = h.send(groupEvent({ text: '撤回测试', messageId: notice.messageId }));
    await entry.promise;
    expect(h.ingress.invalidateSource!(notice)).toBe(true);
    finish.resolve({ text: '不应发送' });
    await sending;
    expect(h.delivered).toHaveLength(0);
    expect(h.db.prepare(`SELECT json_extract(meta,'$.modelUse') FROM atoms`).pluck().get()).toBe('recalled');
  });

  it('respects isolated persona, native thread and full adapter address on edited messages', async () => {
    const h = await boot();
    const edit = { platform: 'telegram-work', scopeKey: 'telegram-work:group:-123', messageId: '88', senderId: '12', threadId: '3', kind: 'edit' } as const;
    seedAtom(h.db, { ...edit, id: 'iso', kind: 'utterance', personaId: 'person', adapterId: edit.platform, authorId: edit.senderId,
      content: '原版', meta: { origin: 'inbound', threadId: '3' } });
    expect(h.ingress.invalidateSource!({ ...edit, platform: 'telegram' })).toBe(false);
    expect(h.ingress.invalidateSource!({ ...edit, threadId: '4' })).toBe(false);
    expect(h.ingress.invalidateSource!(edit)).toBe(true);
    expect(h.ctx.cognitive.getAtom('iso')?.meta.modelUse).toBe('edited');
  });

  it('keeps private Telegram topics separate in the recent window and automatic raw recall, including edits', async () => {
    const h = await boot();
    const sessionId = 'telegram:private:7';
    const send = vi.fn(async () => {});
    h.platform.registerAdapter({ id: 'telegram', network: 'telegram', selfId: '99', send,
      capabilities: { streaming: false, quote: true, forward: false, segmentedReply: false, richSegments: false, actions: [] } });
    const ask = (text: string, messageId: string, threadId?: string) => h.send(privateEvent({ platform: 'telegram', scopeKey: sessionId,
      sessionId, senderId: '7', botUid: '99', text, threadId, messageId }));
    await ask('南山徒步路线 BLUE_OLDER', '10', '1');
    await ask('南山徒步路线 GREEN_NEXT', '11', '2');
    await ask('南山徒步路线怎么走？', '12', '1');
    expect(JSON.stringify(h.llm.calls.at(-1)?.messages)).toContain('BLUE_OLDER');
    expect(JSON.stringify(h.llm.calls.at(-1)?.messages)).not.toContain('GREEN_NEXT');
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ threadId: '1' }), expect.anything());
    const edit = { kind: 'edit', platform: 'telegram', scopeKey: sessionId, messageId: '10', senderId: '7' } as const;
    expect(h.ingress.invalidateSource!({ ...edit, threadId: '2' })).toBe(false);
    expect(h.ingress.invalidateSource!({ ...edit, threadId: '1' })).toBe(true);
    await ask('南山徒步路线怎么走？', '13');
    expect(JSON.stringify(h.llm.calls.at(-1)?.messages)).not.toMatch(/BLUE_OLDER|GREEN_NEXT/);
  });

  it('does not expose a rejected attachment as a locally sendable meme or submit a second chat', async () => {
    const h = await boot({ visionEnricher: async () => { throw refusal('input'); } });
    await h.send(groupEvent({ messageId: 'img', images: [{ url: 'https://1.1.1.1/image.png', isAnimatedMeme: true }] }));
    expect(h.llm.calls).toHaveLength(0);
    expect(h.db.prepare(`SELECT json_extract(meta,'$.modelUse') FROM atoms WHERE message_id='img'`).pluck().get()).toBe('blocked');
    const sha = h.db.prepare('SELECT sha256 FROM media_assets').pluck().get() as string;
    h.media.review(sha, 'approved', 'studio', scopeKey);
    expect(h.media.canSendAsMeme(sha, viewer)).toBe(false);
    expect(h.media.sharing(sha, scopeKey)?.canPublish).toBe(false);
  });

  it('settles crashes without opening failed evidence or starving the next thread', () => {
    const db = openLedgerDb();
    onTestFinished(() => { db.close(); });
    seedAtom(db, { id: 'held', authorId: 'u', meta: { modelUse: 'pending' } });
    recoverInterruptedTurns(db, Date.now());
    settleInputs(db, scopeKey, ['held']);
    expect(db.prepare(`SELECT json_extract(meta,'$.modelUse') FROM atoms`).pluck().get()).toBe('uncertain');
    seedAtom(db, { id: 'topic', messageId: 'request', content: '独立话题', authorId: 'u', meta: { threadId: '1', origin: 'inbound' } });
    for (let i = 0; i < 60; i++) seedAtom(db, { id: `traffic-${i}`, authorId: 'other', meta: { threadId: '2', origin: 'inbound' } });
    const history = createRecentHistoryService(db);
    const request = { scopeKey, viewer, tools: [], personaId: 'default', current: { text: '继续' } } as const;
    history.buildWindow(request, 100);
    const text = history.buildWindow({ ...request, recentFocus: { threadId: '1', requester: 'u' } }, 100).text;
    expect(text).toContain('独立话题');
    expect(text).not.toMatch(/traffic|held/);
  });

  it('charges earlier generations against the time available after a tool, not the tool wait', async () => {
    const h = await boot();
    vi.useFakeTimers();
    try {
      const execute = vi.fn(async () => { await new Promise(resolve => setTimeout(resolve, 3000)); return 'done'; });
      const tool = { name: 'wait_demo', description: 'test', parameters: { type: 'object' as const, properties: {} }, execute };
      h.ctx.pipeline.registerTool(tool);
      const chat = vi.spyOn(h.llm.service, 'chat')
        .mockImplementationOnce(async () => {
          await new Promise(resolve => setTimeout(resolve, 750));
          return { text: '', toolCalls: [{ name: tool.name, args: {}, id: '1' }] };
        }).mockImplementationOnce(() => new Promise(() => {}));
      const pending = runReasonLoop({ event: privateEvent(), tools: [tool], llm: h.llm.service, pipeline: h.ctx.pipeline,
        systemPrompt: 'test', userText: 'test', llmTimeoutMs: 1000 });
      await vi.advanceTimersByTimeAsync(3999);
      expect(chat).toHaveBeenCalledTimes(2);
      expect(execute).toHaveBeenCalledOnce();
      expect(chat.mock.calls[1]![0].signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(chat.mock.calls[1]![0].signal?.aborted).toBe(true);
      await expect(pending).resolves.toMatchObject({ error: 'timeout:1000ms' });
    } finally { vi.useRealTimers(); }
  });

  it('shrinks text before an overflow retry and stops if only the current request is left', async () => {
    const h = await boot();
    const chat = vi.spyOn(h.llm.service, 'chat').mockRejectedValue(Object.assign(new Error('too long'), { code: 'CONTEXT_OVERFLOW' }));
    const params = { event: groupEvent(), tools: [], llm: h.llm.service, pipeline: h.ctx.pipeline, systemPrompt: '稳定前缀', userText: '真实问题' };
    const result = await runReasonLoop({ ...params, historyText: '旧对话'.repeat(500) });
    expect(result.failureCode).toBe('CONTEXT_OVERFLOW');
    expect(chat).toHaveBeenCalledTimes(2);
    expect(chat.mock.calls[0]![0].messages).toHaveLength(2);
    expect(chat.mock.calls[1]![0].messages).toEqual([{ role: 'user', content: '真实问题' }]);
    expect(chat.mock.calls[1]![0].attemptBudget).toBe(chat.mock.calls[0]![0].attemptBudget);
    chat.mockClear();
    await runReasonLoop(params);
    expect(chat).toHaveBeenCalledOnce();
  });
});
