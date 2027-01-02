import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createLiveHarness, groupEvent, privateEvent, type LiveHarnessOptions } from './live-harness.ts';
import { installSocialControl } from '../../src/engine/social-control.ts';
import { learnableAtomSql } from '../../src/ledger/learning-policy.ts';
import type { ControlledSteerScheduler } from '../../src/engine/actor.ts';

const scopeKey = 'qq:group:100';
const recall = { kind: 'recall', platform: 'onebot', scopeKey, senderId: 'u1', messageId: 'second' } as const;
async function setup(options: LiveHarnessOptions = {}) {
  const h = await createLiveHarness(options);
  onTestFinished(() => h.close());
  return h;
}

describe('secondary input lifetime', () => {
  it.each(['queued', 'guard', 'no tool'] as const)('does not hand a withdrawn steer back to the actor: %s', async phase => {
    const h = await setup();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const guard = Promise.withResolvers<void>();
    const finishGuard = Promise.withResolvers<void>();
    if (phase === 'no tool') {
      vi.spyOn(h.llm.service, 'chat').mockImplementationOnce(async () => {
        started.resolve(); await release.promise; return { text: '主回合完成' };
      });
    } else {
      h.llm.controller.toolCallsQueue.push([{ id: '1', name: 'hold', args: {} }]);
      h.ctx.pipeline.registerTool({ name: 'hold', resident: true, description: '暂停', parameters: { type: 'object' },
        execute: async () => { started.resolve(); await release.promise; return 'ok'; } });
    }
    h.ctx.pipeline.registerGuard('pause', async event => {
      if (event.messageId === 'second') { guard.resolve(); await finishGuard.promise; }
    });
    const steer = vi.spyOn(h.ctx.actor as ControlledSteerScheduler, 'steer');
    const first = h.ingress.submit(groupEvent({ messageId: 'first', text: '开始处理' }));
    await started.promise;
    const second = h.ingress.submit(groupEvent({ messageId: 'second', text: '不应继续 STEER_BODY' }));
    let invalidated = false;
    try {
      await h.waitFor(() => steer.mock.results.length > 0);
      if (phase === 'guard') { release.resolve(); await guard.promise; }
      expect(h.ingress.invalidateSource!({ ...recall, senderId: 'other' })).toBe(false);
      invalidated = h.ingress.invalidateSource!(recall);
    } finally { release.resolve(); finishGuard.resolve(); }
    const [main, extra] = await Promise.all([first, second]);
    expect(invalidated).toBe(true);
    expect(main).toMatchObject({ kind: 'turn', result: { outcome: 'committed' } });
    expect(extra).toMatchObject({ kind: 'turn', result: { status: 'aborted', outcome: 'aborted' } });
    expect(h.delivered).toHaveLength(1);
    expect(JSON.stringify(h.llm.calls)).not.toContain('STEER_BODY');
    expect(h.db.prepare("SELECT count(*) FROM atoms WHERE message_id='second'").pluck().get()).toBe(0);
    expect(h.db.prepare('SELECT count(*) FROM turn_traces').pluck().get()).toBe(1);
  });

  it.each(['merged', 'injected', 'sending'] as const)('vetoes the reply and its derived facts when a secondary input is recalled: %s', async mode => {
    const h = await setup({ actorDebounceMs: mode === 'injected' ? 0 : 30 });
    h.llm.controller.reply = '本轮综合结论 A_SECRET';
    const first = groupEvent({ messageId: 'first', text: '讨论行程' });
    const second = groupEvent({ messageId: 'second', text: '补充细节 B_SECRET' });
    if (mode === 'sending') {
      const send = h.platform.deliver.bind(h.platform);
      vi.spyOn(h.platform, 'deliver').mockImplementationOnce(async request => {
        const receipt = await send(request);
        h.ingress.invalidateSource!(recall);
        return { ...receipt, messageId: 'assistant-reply' };
      });
    }
    if (mode === 'injected') {
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      h.llm.controller.toolCallsQueue.push([{ id: '2', name: 'pause', args: {} }]);
      h.ctx.pipeline.registerTool({ name: 'pause', resident: true, description: '暂停', parameters: { type: 'object' },
        execute: async () => { started.resolve(); await release.promise; return 'ok'; } });
      const p = h.runner.submit(first);
      await started.promise;
      const s = h.runner.submit(second);
      release.resolve();
      await Promise.all([p, s]);
      expect(JSON.stringify(h.llm.calls.at(-1)?.messages)).toContain('同用户追问');
    } else await Promise.all([h.send(first), h.send(second)]);
    expect(h.delivered).toHaveLength(1);
    const replyId = h.db.prepare('SELECT id FROM atoms WHERE author_id IS NULL').pluck().get() as string;
    expect(replyId).toBeTruthy();
    if (mode !== 'sending') {
      const claim = h.ctx.cognitive.appendClaim({ scopeKey, visibility: 'group_shared', content: '由回复形成的结论 C_SECRET',
        sourceAtomIds: [replyId], subjectKey: 'plan' });
      expect(h.ingress.invalidateSource!(recall)).toBe(true);
      expect(h.ctx.cognitive.getAtom(claim.id)?.meta.modelUse).toBe('recalled');
    }
    expect(h.db.prepare(`SELECT content, ${learnableAtomSql('a')} AS usable, json_extract(meta,'$.modelUse') AS state
      FROM atoms a WHERE id=?`).get(replyId)).toEqual({ content: '本轮综合结论 A_SECRET', usable: 0, state: 'recalled' });
    expect(h.db.prepare(`SELECT json_type(meta, '$.modelUse') FROM atoms WHERE message_id='first'`).pluck().get()).toBeNull();
    h.llm.controller.reply = '好的';
    await h.send(groupEvent({ text: '行程怎么安排？', ...(mode === 'sending' ? {
      replyToId: 'assistant-reply', quoted: { messageId: 'assistant-reply', text: 'A_SECRET' }, isReplyToBot: true,
    } : {}) }));
    expect(JSON.stringify(h.llm.calls.at(-1)?.messages)).not.toMatch(/[ABC]_SECRET/);
    expect(h.referenceCalls.reply).toBe(0);
  });
});

describe('temporary intent uses transport evidence, not the wake decision', () => {
  it('applies prior meeting restrictions across a merged batch, without parsing a new cancellation', async () => {
    const h = await setup({ actorDebounceMs: 30 });
    const execute = vi.fn(async () => 'voice');
    h.ctx.pipeline.registerTool({ name: 'tts_speak', description: '语音', resident: true, parameters: { type: 'object' }, execute });
    await h.send(privateEvent({ text: '我在开会' }));
    h.llm.controller.toolCallsQueue.push([{ id: 'voice', name: 'tts_speak', args: {} }]);
    await Promise.all([h.send(privateEvent({ text: '我开完会了' })), h.send(privateEvent({ text: '讲个故事' }))]);
    expect(h.delivered).toHaveLength(2);
    expect(execute).not.toHaveBeenCalled();
    expect(JSON.stringify(h.llm.calls.at(-1)?.messages)).toContain('对方希望简短回答');
    expect(h.db.prepare(`SELECT COUNT(*) FROM atoms WHERE json_type(meta,'$.intentPersona') IS NOT NULL`).pluck().get()).toBe(1);
  });

  it.each(['continuation', 'always', 'no segment'] as const)('cannot create or lift a group restriction via %s', async mode => {
    const h = await setup({ runnerConfig: mode === 'always' ? { wakeWords: ['开会', '开完会'] } : {} });
    installSocialControl(h.ctx, false);
    if (mode === 'always') h.ctx.governance.upsertRule({ sessionId: 'group:100', wakeMode: 'always' });
    const say = async (text: string) => {
      if (mode === 'continuation') await h.send(groupEvent({ text: '' }));
      const count = h.llm.calls.length;
      await h.send(groupEvent({ text, isAtBot: mode === 'no segment', botUid: '900', segments: [{ type: 'text', data: { text } }] }));
      expect(h.llm.calls).toHaveLength(count + 1);
      return JSON.stringify(h.llm.calls.at(-1)?.messages);
    };
    expect(await say('我正在开会')).not.toContain('对方希望简短回答');
    const text = '我正在开会';
    await h.send(groupEvent({ text, botUid: '900', segments: [{ type: 'at', data: { qq: '900' } }, { type: 'text', data: { text } }] }));
    expect(JSON.stringify(h.llm.calls.at(-1)?.messages)).toContain('对方希望简短回答');
    expect(await say('我开完会了')).toContain('对方希望简短回答');
    expect(h.db.prepare(`SELECT COUNT(*) FROM atoms WHERE json_type(meta,'$.intentPersona') IS NOT NULL`).pluck().get()).toBe(1);
  });
});
