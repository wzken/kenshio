import { describe, expect, it, onTestFinished, vi } from 'vitest';
import * as cron from '../../plugins/ext-cron/index.ts';
import { completeReminder } from '../../src/engine/reminder-control.ts';
import { isActionInquiry } from '../../src/engine/turn-awareness.ts';
import { changeMemoryTopic } from '../../src/ledger/memory-consent.ts';
import { containsLinkCode } from '../../src/shared/linked-code.ts';
import { createLiveHarness, groupEvent, privateEvent, type LiveHarnessOptions } from './live-harness.ts';

async function boot(options: LiveHarnessOptions = {}) {
  const h = await createLiveHarness(options);
  onTestFinished(() => h.close());
  h.ctx.provide('webui', { registerPage: () => () => {}, registerRoute: () => () => {} } as never);
  await h.ctx.plugin(cron, { timezone: 'Asia/Shanghai', tickIntervalMs: 60_000 });
  const jobs = () => h.db.prepare('SELECT count(*) FROM ext_cron_jobs').pluck().get();
  return { ...h, jobs, last: () => {
    const content = h.delivered.at(-1)?.content;
    return typeof content === 'string' ? content : content?.text;
  } };
}

const ask = '明天提醒我开会';
const answer = '早上八点';

describe('gated, receipt-driven clarification', () => {
  it('does not let anyone else or ambient messages complete the original request', async () => {
    const h = await boot();
    await h.send(groupEvent({ text: ask }));
    expect(h.last()).toMatch(/^明天几点/);
    expect(h.llm.calls).toHaveLength(0);
    await h.send(groupEvent({ text: answer, senderId: 'u2' }));
    await h.send(groupEvent({ text: answer, isAtBot: false }));
    expect(h.jobs()).toBe(0);
    const n = h.llm.calls.length;
    await h.send(groupEvent({ text: answer }));
    expect(h.last()).toMatch(/已创建.*cron_.*下次执行/);
    expect(h.jobs()).toBe(1);
    expect(h.llm.calls).toHaveLength(n);
    expect(JSON.stringify(h.db.prepare('SELECT content FROM atoms').all())).not.toContain(ask);
    expect(JSON.stringify(h.db.prepare('SELECT impulse_json FROM turn_traces').all())).not.toContain(ask);
    await h.send(groupEvent({ text: answer }));
    expect(h.jobs()).toBe(1);
  });

  it('does not seal a local private request into a companion appointment or a model prompt', async () => {
    const h = await boot();
    await h.send(privateEvent({ text: '后天提醒我买菜' }));
    expect(h.last()).toMatch(/^后天几点/);
    await h.send(privateEvent({ text: '下午三点半' }));
    expect(h.last()).toMatch(/已创建.*下次执行.*15:30/);
    expect(h.jobs()).toBe(1);
    expect(h.llm.calls).toHaveLength(0);
    expect(h.db.prepare('SELECT count(*) FROM atoms').pluck().get()).toBe(0);
    await h.send(privateEvent({ text: '你刚才干嘛了？' }));
    expect(h.last()).toContain('已确认创建提醒');
    expect(h.last()).not.toMatch(/买菜|cron_|15:30/);
    expect(h.llm.calls).toHaveLength(0);
    await h.send(privateEvent({ text: '停止主动关心' }));
    expect(h.last()).not.toMatch(/几点|提醒请求/);
    expect(h.jobs()).toBe(1);
  });

  it.each(['blocked', 'failed'])('never arms after a %s prompt', async cause => {
    const h = await boot(cause === 'blocked' ? { blockedWords: ['几点'] } : {});
    if (cause === 'failed') vi.spyOn(h.platform, 'deliver').mockRejectedValueOnce(new Error('not delivered'));
    await h.send(privateEvent({ text: ask }));
    expect(h.last() ?? '').not.toContain('明天几点');
    await h.send(privateEvent({ text: answer }));
    expect(h.jobs()).toBe(0);
    expect(h.last()).not.toMatch(/已创建/);
  });

  it('rechecks permissions on the second turn and cannot replay an old answer on re-enable', async () => {
    const h = await boot();
    await h.send(privateEvent({ text: ask }));
    expect(h.last()).toMatch(/^明天几点/);
    let allow = false;
    h.ctx.pipeline.registerTurnRule({ id: 'test-cron', resolve: () => allow ? {} : { allowedTools: [] } });
    await h.send(privateEvent({ text: answer }));
    expect(h.last()).toContain('不能创建');
    expect(h.jobs()).toBe(0);
    allow = true;
    await h.send(privateEvent({ text: answer }));
    expect(h.jobs()).toBe(0);
  });

  it('does not bypass required prefix or create into the main room from a topic', async () => {
    const h = await boot({ runnerConfig: { privateWakePrefixRequired: true, chatWakePrefix: 'chat' } });
    await h.send(privateEvent({ text: ask }));
    expect(h.delivered).toHaveLength(0);
    await h.send(groupEvent({ text: '/chat ' + ask, threadId: '10' }));
    expect(h.last()).toMatch(/话题.*未执行.*私聊/);
    expect(h.jobs()).toBe(0);
    expect(h.llm.calls).toHaveLength(0);
  });

  it('refuses stale dialog events, never treating pasted codes as time completions', async () => {
    const h = await boot();
    const event = privateEvent({ text: answer });
    expect(containsLinkCode('随手粘贴 ＫＳ- L１-\u200b' + '1'.repeat(32))).toBe(true);
    expect(containsLinkCode('早上八点')).toBe(false);
    const rejected = await completeReminder(h.ctx, event, answer, 't', { decidedBy: {} },
      h.ctx.cognitive.personas.getDefault()!, Date.now(), new AbortController().signal);
    expect(rejected.text).toContain('失效');
    expect(h.jobs()).toBe(0);
  });

  it('uses an authoritative receipt when chat fails after creation, not a second write', async () => {
    const h = await boot();
    const chat = h.llm.service.chat.bind(h.llm.service);
    h.llm.controller.toolCallsQueue.push([{ id: 'create-1', name: 'schedule_task', args: { delayMinutes: 15, payload: '买菜' } }]);
    vi.spyOn(h.llm.service, 'chat').mockImplementationOnce(chat).mockRejectedValueOnce(new Error('model unavailable'));
    await h.send(privateEvent({ text: '十五分钟后提醒我买菜' }));
    expect(h.jobs()).toBe(1);
    expect(h.last()).toMatch(/已创建.*cron_.*下次执行/);
    expect(h.last()).not.toMatch(/买菜|模型/);
    await h.send(privateEvent({ text: '你刚才做了什么？' }));
    expect(h.last()).toMatch(/已确认创建提醒.*没能完成正常回复/);
    expect(h.jobs()).toBe(1);
  });

  it('invalidates a confirmed question when the source is recalled before the answer', async () => {
    const h = await boot();
    await h.send(privateEvent({ text: ask, messageId: 'draft' }));
    expect(h.last()).toMatch(/^明天几点/);
    expect(h.ingress.invalidateSource!({ platform: 'onebot', scopeKey: 'qq:private:u1', messageId: 'draft', senderId: 'u1', kind: 'recall' })).toBe(true);
    await h.send(privateEvent({ text: answer }));
    expect(h.jobs()).toBe(0);
  });

  it('closes only the original author’s unfinished clarification when starting a new topic', async () => {
    const h = await boot();
    await h.send(groupEvent({ text: ask }));
    await h.send(groupEvent({ text: ask, senderId: 'u2' }));
    await h.send(groupEvent({ text: '/新话题' }));
    await h.send(groupEvent({ text: answer }));
    expect(h.jobs()).toBe(0);
    await h.send(groupEvent({ text: answer, senderId: 'u2' }));
    expect(h.jobs()).toBe(1);
  });

  it.each(['rule', 'persona', 'binding'])('revalidates %s after approval wait without repeating pre-execute', async change => {
    const h = await boot();
    await h.send(privateEvent({ text: ask }));
    const pre = vi.fn(async () => {
      const { personas } = h.ctx.cognitive;
      if (change === 'rule') h.ctx.governance.upsertRule({ sessionId: 'private:u1', disabledPlugins: ['ext-cron'] });
      else if (change === 'persona') personas.update(personas.getDefault()!.id, { toolMode: 'none' });
      else {
        personas.create({ id: 'new', name: '换人', body: '新的设定' });
        personas.bindSession('qq:private:u1', 'new');
      }
      return { kind: 'allow' as const };
    });
    h.ctx.on('tools/pre-execute', pre);
    await h.send(privateEvent({ text: answer }));
    expect(pre).toHaveBeenCalledOnce();
    expect(h.jobs()).toBe(0);
    expect(h.last()).not.toContain('已创建');
  });

  it('does not discard independent receipts or reveal a blocked final answer', async () => {
    const h = await boot();
    const chat = h.llm.service.chat.bind(h.llm.service);
    h.llm.controller.toolCallsQueue.push(Array.from({ length: 4 }, (_, i) => ({ id: `call-${i}`, name: 'schedule_task',
      args: { delayMinutes: 10 + i, payload: `not-for-display-${i}` } })));
    vi.spyOn(h.llm.service, 'chat').mockImplementationOnce(chat).mockResolvedValueOnce({ text: 'secret', finishReason: 'content_filter' });
    await h.send(privateEvent({ text: '设置几个定时提醒' }));
    expect(h.jobs()).toBe(4);
    expect(h.last()).toContain('另有 1 项操作');
    expect(h.last()).not.toMatch(/not-for-display|secret/);
  });
});

describe('local action awareness', () => {
  const question = '你刚才干嘛了';
  it('uses confirmed outcomes only, scoped to a short, authorized window', async () => {
    const h = await boot();
    expect(isActionInquiry('举例说明“你刚才干嘛了”这句话')).toBe(false);
    expect(isActionInquiry('后台任务 job-123 进度')).toBe(true);
    const event = privateEvent({ text: '只是说句话', messageId: 'source' });
    h.llm.controller.reply = '我已创建提醒，文件放在 /tmp/private-token';
    await h.send(event);
    await h.send(privateEvent({ text: question, senderId: 'u2', sessionId: 'private:u2' }));
    expect(h.last()).toContain('没有能核实');
    await h.send(privateEvent({ text: question }));
    expect(h.last()).toContain('我回了文字');
    expect(h.last()).not.toMatch(/创建提醒|private-token/);
    await h.send(privateEvent({ text: '/回退' }));
    await h.send(privateEvent({ text: question }));
    expect(h.last()).toContain('没有能核实');
    await h.send(privateEvent({ text: '/恢复上下文' }));
    await h.send(privateEvent({ text: question }));
    expect(h.last()).toContain('我回了文字');
    h.ingress.invalidateSource!({ platform: 'onebot', scopeKey: 'qq:private:u1', messageId: 'source', senderId: 'u1', kind: 'recall' });
    await h.send(privateEvent({ text: question }));
    expect(h.last()).toContain('没有能核实');
    expect(h.llm.calls).toHaveLength(1);
  });

  it('distinguishes unknown delivery from a model failure and expires stale evidence', async () => {
    const h = await boot();
    vi.spyOn(h.platform, 'deliver').mockRejectedValueOnce(new Error('lost reply'));
    await h.send(privateEvent({ text: '问你个问题' }));
    await h.send(privateEvent({ text: '你刚才为什么没回复我？' }));
    expect(h.last()).toContain('没拿到明确的送达结果');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60_000);
    try {
      await h.send(privateEvent({ text: question }));
      expect(h.last()).toContain('没有能核实');
    } finally { clock.mockRestore(); }
    expect(h.llm.calls).toHaveLength(1);
  });

  it('overrides a false model confirmation after rejection and respects a subsequent permission change', async () => {
    const h = await boot();
    h.llm.controller.reply = '好的，已经创建成功！';
    h.llm.controller.toolCallsQueue.push([{ id: 'bad', name: 'schedule_task', args: { payload: '不应执行', cron: 'bad' } }]);
    await h.send(privateEvent({ text: '请创建定时提醒' }));
    expect(h.last()).not.toContain('已经创建成功');
    await h.send(privateEvent({ text: question }));
    expect(h.last()).toContain('请求被拒绝');
    expect(h.jobs()).toBe(0);
    h.ctx.pipeline.registerTurnRule({ id: 'now-no-tools', resolve: () => ({ allowedTools: [] }) });
    await h.send(privateEvent({ text: question }));
    expect(h.last()).toContain('没有能核实');
  });

  it('does not preview invented success or disclose receipts revoked during decoration', async () => {
    const h = await boot();
    const chat = h.llm.service.chat.bind(h.llm.service);
    const onProgress = vi.fn();
    h.llm.controller.toolCallsQueue.push([{ id: 'real', name: 'schedule_task', args: { delayMinutes: 20, payload: '带伞' } }]);
    vi.spyOn(h.llm.service, 'chat').mockImplementationOnce(chat).mockImplementationOnce(async req => {
      req.onDelta?.({ text: '虚构的回执' });
      return { text: '虚构的回执' };
    });
    h.ctx.on('bot/after-llm', () => {
      h.ctx.governance.upsertRule({ sessionId: 'private:u1', disabledPlugins: ['ext-cron'] });
    });
    await h.send(privateEvent({ text: '请设置定时提醒', onProgress }));
    expect(h.jobs()).toBe(1);
    expect(JSON.stringify(onProgress.mock.calls)).not.toContain('虚构的回执');
    expect(h.delivered).toHaveLength(0);
  });

  it('never reads a restricted source or substitutes a different actor after a persona change', async () => {
    const h = await boot();
    await h.send(privateEvent({ text: '我今天在加班' }));
    const { personas } = h.ctx.cognitive;
    const scope = 'qq:private:u1';
    const original = personas.getDefault()!.id;
    personas.create({ id: 'p2', name: '新朋友', body: '别的人格' });
    personas.bindSession(scope, 'p2');
    await h.send(privateEvent({ text: question }));
    expect(h.last()).toContain('没有能核实');
    personas.bindSession(scope, original);
    h.db.transaction(() => changeMemoryTopic(h.db, scope, '工作', true, Date.now())).immediate();
    await h.send(privateEvent({ text: question }));
    expect(h.last()).toContain('没有能核实');
  });
});

describe('temporary choices in a real turn', () => {
  it('keeps a stable resident prefix, vetoes voice execution and resumes after direct cancellation', async () => {
    const h = await boot();
    const execute = vi.fn(async () => '模拟语音');
    h.ctx.pipeline.registerTool({ name: 'tts_speak', description: '合成语音', resident: true,
      parameters: { type: 'object', properties: {} }, execute });
    const allow: boolean[] = [];
    h.ctx.on('bot/after-llm', req => { allow.push(req.decision.allowedTools?.includes('tts_speak') ?? true); });
    const callVoice = () => h.llm.controller.toolCallsQueue.push([{ id: 'voice', name: 'tts_speak', args: {} }]);
    await h.send(privateEvent({ text: '今天过得如何' }));
    const prefix = h.runner.lastStablePrefix('qq:private:u1');
    callVoice();
    await h.send(privateEvent({ text: '我正在开会', messageId: 'meeting' }));
    expect(JSON.stringify(h.llm.calls.at(-1)?.messages)).toContain('简短回答');
    expect(h.runner.lastStablePrefix('qq:private:u1')).toEqual(prefix);
    expect(h.db.prepare(`SELECT json_extract(meta,'$.intentPersona') FROM atoms WHERE message_id='meeting'`).pluck().get()).toBeTruthy();
    callVoice();
    await h.send(privateEvent({ text: '介绍一下你的能力' }));
    expect(execute).not.toHaveBeenCalled();
    expect(allow).toEqual([true, false, false]);
    callVoice();
    await h.send(privateEvent({ text: '我开完会了' }));
    expect(execute).toHaveBeenCalledTimes(1);
    expect(allow.at(-1)).toBe(true);
  });

  it('does not carry a failed, one-turn or quoted restriction over to the next reply', async () => {
    const h = await boot();
    h.llm.controller.failNext = true;
    await h.send(privateEvent({ text: '我在开会' }));
    await h.send(privateEvent({ text: '这次简单说' }));
    expect(JSON.stringify(h.llm.calls.at(-1)?.messages)).toContain('简短回答');
    await h.send(privateEvent({ text: '我在开会', quoted: { text: '举个例子' } }));
    await h.send(privateEvent({ text: '请详细介绍' }));
    expect(JSON.stringify(h.llm.calls.at(-1)?.messages)).not.toContain('对方希望简短回答');
    expect(h.db.prepare(`SELECT count(*) FROM atoms WHERE json_type(meta,'$.intentPersona') IS NOT NULL`).pluck().get()).toBe(0);
  });
});
