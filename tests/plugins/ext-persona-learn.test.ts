import { personaHarness } from './persona-harness.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  Context,
  Service,
  type ChatRequest,
  type ChatResult,
  type LlmService,
  type UnifiedMessageEvent,
} from '../../src/contracts.ts';
import * as personaLearnPlugin from '../../plugins/ext-persona-learn/index.ts';
import { isUsableSample, sanitizeSample, stratifiedSample, type PersonaSample } from '../../plugins/ext-persona-learn/sampler.ts';

describe('ext-persona-learn sampler (iris stratified sampling port)', () => {
  it('sanitizes PII and rejects low-value samples', () => {
    expect(sanitizeSample('联系 a@b.com 或 13800138000 https://x.test/a?token=1')).toBe('联系 [邮箱] 或 [手机号] https://x.test/a?[查询参数]');
    expect(isUsableSample('今天好累啊')).toBe(true);
    expect(isUsableSample('短')).toBe(false);
    expect(isUsableSample('https://example.com/x')).toBe(false);
    expect(isUsableSample('/help')).toBe(false);
    expect(isUsableSample('😀😀😀')).toBe(false);
    expect(isUsableSample('aaaaaaaaaaaa')).toBe(false);
  });

  it('caps per-group and per-user share with time-spread buckets', () => {
    const samples: PersonaSample[] = [];
    let id = 1;
    for (let g = 0; g < 2; g++) {
      for (let u = 0; u < 4; u++) {
        for (let i = 0; i < 10; i++) {
          samples.push({ id: id++, scopeKey: `qq:group:g${g}`, groupId: `g${g}`, userId: `u${u}`, text: `样本 ${g}-${u}-${i}`, createdAt: i });
        }
      }
    }
    const picked = stratifiedSample(samples, 10);
    expect(picked.length).toBeLessThanOrEqual(10);
    const groupCounts = new Map<string, number>();
    const userCounts = new Map<string, number>();
    for (const s of picked) {
      groupCounts.set(s.groupId, (groupCounts.get(s.groupId) ?? 0) + 1);
      userCounts.set(s.userId, (userCounts.get(s.userId) ?? 0) + 1);
    }
    expect(Math.max(...groupCounts.values())).toBeLessThanOrEqual(3);
    expect(Math.max(...userCounts.values())).toBeLessThanOrEqual(2);
  });
});

class MockLlm extends Service implements LlmService {
  calls = 0;
  readonly reviewApprove: boolean;
  constructor(ctx: Context, reviewApprove = true) { super(ctx, 'llm'); this.reviewApprove = reviewApprove; }
  async chat(_req: ChatRequest): Promise<ChatResult> {
    this.calls++;
    if (this.calls === 1) {
      return { text: '```json\n{"tone":["简短"],"verbosity":"short","sentence_rhythm":"短句","punctuation":["句号"],"emoji_style":"low","interaction_patterns":[],"humor_style":[],"avoid_patterns":[],"confidence":0.8,"evidence_summary":"样本偏短"}\n```' };
    }
    if (this.calls === 2) {
      return { text: '```json\n{"block":"回复更简短，先给结论。","confidence":0.82,"summary":"样本普遍短句"}\n```' };
    }
    return { text: `\`\`\`json\n{"verdict":"${this.reviewApprove ? 'approve' : 'reject'}","reason":"${this.reviewApprove ? '只描述风格' : '包含具体语录'}"}\n\`\`\`` };
  }
  resolveModelInfo(_task: ChatRequest['task'], model?: string) {
    return {
      uid: model ?? 'fake/chat',
      contextWindow: 128_000,
      maxTokens: 2048,
      capabilities: { vision: false, tools: true, jsonMode: false, reasoning: false, embedding: false },
    };
  }
  async judge() { return {}; }
  async embed(): Promise<never> { throw new Error('unused'); }
  async transcribe(): Promise<never> { throw new Error('ASR not configured'); }
  embedProfile() { return undefined; }
}

describe('ext-persona-learn command', () => {
  // 每个用例独立 dataDir：插件默认把样本写到仓库 data/plugin-data/，
  // 用生产目录会让测试样本混进真实语料，也会被真实语料干扰（多群时抽样会按群上限裁剪）。
  const cleanups: Array<() => void | Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });
  const tempDataDir = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-persona-learn-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
  };

  it('samples observed group messages and hands a candidate to persona-evolve', async () => {
    const dir = tempDataDir();
    const { ctx } = await personaHarness(dir, cleanups, { model: child => new MockLlm(child) });
    let proposed = '';
    ctx.on('persona/evolution-submit', (request) => {
      proposed = String(request.input.block ?? '');
      request.reply('候选已登记 rev_test');
    });
    await ctx.plugin(personaLearnPlugin, { __dataDir: dir, minSamples: 4, maxSamples: 8 });

    for (let i = 0; i < 8; i++) {
      const ev = {
        platform: 'onebot', chatType: 'group', sessionId: 'group:learn', groupId: 'learn',
        senderId: `u${i % 3}`, senderName: `用户${i}`, isAtBot: false, isReplyToBot: false,
        text: `这是第 ${i} 条有意义的群聊样本`,
        reply: async () => {},
      } as unknown as UnifiedMessageEvent;
      ev.messageId = `observed-${i}`;
      ctx.cognitive.appendUtterance({ id: ev.messageId, messageId: ev.messageId, adapterId: ev.platform, authorId: ev.senderId,
        scopeKey: 'qq:group:learn', visibility: 'group_shared', content: ev.text, meta: { origin: 'inbound', observed: true, impulseId: ev.messageId } });
      ctx.emit('turn/observed', { event: ev, scopeKey: 'qq:group:learn' });
    }

    const spec = ctx.pipeline.listTools().find((t) => t.name === 'persona_learn')!.spec;
    const event = {
      platform: 'onebot', chatType: 'group', sessionId: 'group:learn', groupId: 'learn',
      senderId: 'admin', senderName: '管理员', isAtBot: true, isReplyToBot: false, text: '/persona-learn run',
      reply: async () => {},
    } as unknown as UnifiedMessageEvent;
    const out = String(await spec.execute({ input: 'run' }, { event, signal: new AbortController().signal }));
    expect(out).toContain('已提炼风格特征');
    const summary = JSON.parse(String(await ctx.pipeline.listTools().find((t) => t.name === 'persona_learn_summary')!.spec.execute({}, { event, signal: new AbortController().signal })));
    const feature = summary.features[0];
    expect(feature).toBeTruthy();
    const propose = JSON.parse(String(await ctx.pipeline.listTools().find((t) => t.name === 'persona_learn_propose')!.spec.execute({ featureId: feature.id }, { event, signal: new AbortController().signal })));
    expect(propose.ok).toBe(true);
    expect(propose.result).toContain('rev_test');
    expect(proposed).toContain('回复更简短');
  });

  it('rejects legacy text snapshots even if the scope is canonical: no verifiable source IDs', async () => {
    const dir = tempDataDir();
    const data = path.join(dir, 'plugin-data', 'ext-persona-learn');
    fs.mkdirSync(data, { recursive: true });
    const sample = { groupId: 'learn', userId: 'user', text: '这是需要隔离的历史样本', createdAt: 100 };
    fs.writeFileSync(path.join(data, 'samples.json'), JSON.stringify({ version: 1, samples: [
      { ...sample, id: 1 }, { ...sample, id: 2, scopeKey: 'group:learn' }, { ...sample, id: 3, scopeKey: 'qq-team:group:learn' },
    ] }));
    const { ctx } = await personaHarness(dir, cleanups);
    await ctx.plugin(personaLearnPlugin, { __dataDir: dir });
    const summary = ctx.pipeline.listTools().find(tool => tool.name === 'persona_learn_summary')!.spec;
    const result = JSON.parse(String(await summary.execute({}, { signal: new AbortController().signal })));
    expect(result.byScope).toEqual([]);
  });

  it('deduplicates by canonical observed scope and excludes non-memory messages', async () => {
    const dir = tempDataDir();
    const { ctx } = await personaHarness(dir, cleanups);
    await ctx.plugin(personaLearnPlugin, { __dataDir: dir });
    const event: UnifiedMessageEvent = {
      platform: 'onebot', chatType: 'group', sessionId: 'group:learn', groupId: 'learn',
      scopeKey: 'wrong:group:learn', messageId: 'same-id', senderId: 'user', senderName: 'User',
      isAtBot: false, isReplyToBot: false, text: '这是普通群聊里值得采样的发言', reply: async () => {},
    };
    ctx.cognitive.appendUtterance({ id: 'seen', messageId: event.messageId, adapterId: event.platform, authorId: event.senderId,
      scopeKey: 'qq:group:learn', visibility: 'group_shared', content: event.text, meta: { origin: 'inbound', observed: true, impulseId: 'seen' } });
    ctx.emit('turn/observed', { event, scopeKey: 'qq:group:learn' });
    ctx.emit('turn/completed', { event, scopeKey: 'qq:group:learn', outcome: 'committed', committedAt: Date.now() });
    ctx.emit('turn/observed', { event, scopeKey: 'web:group:learn' });
    ctx.emit('turn/observed', { event: { ...event, messageId: 'skip', skipMemory: true }, scopeKey: 'qq:group:learn' });
    ctx.emit('turn/observed', { event: { ...event, messageId: 'synthetic', synthetic: true }, scopeKey: 'qq:group:learn' });

    const summary = ctx.pipeline.listTools().find((tool) => tool.name === 'persona_learn_summary')!.spec;
    const result = JSON.parse(String(await summary.execute({}, { signal: new AbortController().signal })));
    expect(result.byScope).toEqual([{ scopeKey: 'qq:group:learn', samples: 1 }]);
    const other = JSON.parse(String(await summary.execute({}, { event, signal: new AbortController().signal })));
    expect(other.byScope).toEqual([]);
  });

  it('fails closed when the independent reviewer rejects the candidate', async () => {
    const dir = tempDataDir();
    const { ctx } = await personaHarness(dir, cleanups, { model: child => new MockLlm(child, false) });
    await ctx.plugin(personaLearnPlugin, { __dataDir: dir, minSamples: 4, maxSamples: 8 });
    for (let i = 0; i < 8; i++) {
      const ev = {
        platform: 'onebot', chatType: 'group', sessionId: 'group:learn', groupId: 'learn',
        senderId: `u${i}`, senderName: 'u', isAtBot: false, isReplyToBot: false,
        text: `这是第 ${i} 条有意义的群聊样本`, reply: async () => {},
      } as unknown as UnifiedMessageEvent;
      ev.messageId = `observed-${i}`;
      ctx.cognitive.appendUtterance({ id: ev.messageId, messageId: ev.messageId, adapterId: ev.platform, authorId: ev.senderId,
        scopeKey: 'qq:group:learn', visibility: 'group_shared', content: ev.text, meta: { origin: 'inbound', observed: true, impulseId: ev.messageId } });
      ctx.emit('turn/observed', { event: ev, scopeKey: 'qq:group:learn' });
    }
    const spec = ctx.pipeline.listTools().find((t) => t.name === 'persona_learn')!.spec;
    const event = {
      platform: 'onebot', chatType: 'group', sessionId: 'group:learn', groupId: 'learn',
      senderId: 'admin', senderName: '管理员', isAtBot: true, isReplyToBot: false, text: '/persona-learn run', reply: async () => {},
    } as unknown as UnifiedMessageEvent;
    const out = String(await spec.execute({ input: 'run' }, { event, signal: new AbortController().signal }));
    expect(out).toContain('独立审查未通过');
  });
});
