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
  type WebuiRequest,
  type WebuiResponse,
} from '../../src/contracts.ts';
import * as pipelinePlugin from '../../src/engine/pipeline.ts';
import * as learnPlugin from '../../plugins/ext-persona-learn/index.ts';
import * as evolvePlugin from '../../plugins/ext-persona-evolve/index.ts';
import { createPersonaStore } from '../../src/ledger/personas.ts';
import { openLedgerDb } from '../ledger/ledger-test-utils.ts';

class StubLlm extends Service implements LlmService {
  calls = 0;
  constructor(ctx: Context) { super(ctx, 'llm'); }
  async chat(_req: ChatRequest): Promise<ChatResult> {
    this.calls += 1;
    if (this.calls === 1) return { text: '{"tone":["直接"],"verbosity":"short","sentence_rhythm":"短句","punctuation":["句号"],"emoji_style":"low","interaction_patterns":[],"humor_style":[],"avoid_patterns":[],"confidence":0.86,"evidence_summary":"短句为主"}' };
    if (this.calls === 2) return { text: '{"block":"回复更直接，先给结论。","confidence":0.84,"summary":"直接短句"}' };
    return { text: '{"verdict":"approve","reason":"仅描述风格"}' };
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

describe('v2.1.2 persona center integration', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

  it('learn -> pending proposal -> approve updates PersonaStore; reject leaves body intact', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-persona-center-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const db = openLedgerDb();
    cleanups.push(() => db.close());
    const personas = createPersonaStore(db);
    personas.create({ id: 'kenshio', name: '栞汐', body: '你是栞汐。' });
    const ctx = new Context();
    await ctx.plugin(pipelinePlugin, {});
    new StubLlm(ctx);
    ctx.provide('cognitive', { personas } as never);
    const routes = new Map<string, (req: WebuiRequest, res?: WebuiResponse) => unknown>();
    const pages: Array<{ title: string; view: string }> = [];
    ctx.provide('webui', {
      registerPage(page: { title: string; view: string }) { pages.push(page); return () => {}; },
      registerRoute(_plugin: string, method: string, sub: string, handler: (req: WebuiRequest, res?: WebuiResponse) => unknown) {
        routes.set(`${method} ${sub}`, handler);
        return () => {};
      },
    } as never);
    await ctx.plugin(learnPlugin, { __dataDir: dir, minSamples: 4, maxSamples: 8 });
    await ctx.plugin(evolvePlugin, { __dataDir: dir });
    cleanups.push(() => { void ctx.root.fiber.dispose(); });

    for (let i = 0; i < 8; i += 1) {
      const event = {
        platform: 'onebot', chatType: 'group', sessionId: 'group:learn', groupId: 'learn',
        scopeKey: 'qq:group:learn', senderId: `u${i % 2}`, senderName: '成员', isAtBot: false, isReplyToBot: false,
        text: `这是第 ${i + 1} 条完整、自然、有上下文的群聊样本`,
        reply: async () => {},
      };
      ctx.emit('turn/completed', { event: event as never, scopeKey: 'qq:group:learn' as never, outcome: 'committed', committedAt: Date.now() });
    }
    expect(pages.some((page) => page.view === 'persona-center')).toBe(true);
    const learn = await routes.get('POST /learn')!({ body: { scopeKey: 'qq:group:learn' } }, {});
    expect((learn as { ok: boolean }).ok).toBe(true);
    const summary = await routes.get('GET /learn/summary')!({ query: {} }, {});
    const feature = (summary as { features: Array<{ id: string }> }).features[0]!;
    expect(feature).toBeTruthy();

    const proposed = await routes.get('POST /learn/propose')!({ body: { featureId: feature.id } }, {});
    expect((proposed as { ok: boolean }).ok).toBe(true);
    const list = await routes.get('GET /proposals')!({ query: {} }, {});
    const pending = (list as { proposals: Array<{ id: string; status: string; proposedBody: string }> }).proposals.find((item) => item.status === 'pending')!;
    expect(pending).toBeTruthy();
    expect(pending.proposedBody).toContain('回复更直接');
    expect(personas.get('kenshio')?.body).toBe('你是栞汐。');

    const approved = await routes.get('POST /proposals/:id/decide')!(
      { params: { id: pending.id }, body: { decision: 'approve', note: '控制台验收' } },
      {},
    );
    expect((approved as { ok: boolean }).ok).toBe(true);
    expect(personas.get('kenshio')?.body).toContain('回复更直接');

    const second = personas.proposeEvolution({
      personaId: 'kenshio',
      proposedBody: `${personas.get('kenshio')!.body}\n<!-- IRIS_EVOLUTION_START -->\n另一条\n<!-- IRIS_EVOLUTION_END -->`,
      baseRevision: personas.get('kenshio')!.revision,
      rationale: '手工驳回',
    });
    const rejected = await routes.get('POST /proposals/:id/decide')!(
      { params: { id: second.id }, body: { decision: 'reject', note: '风格不合适' } },
      {},
    );
    expect((rejected as { ok: boolean }).ok).toBe(true);
    expect(personas.get('kenshio')?.body).not.toContain('另一条');
    expect(personas.listEvolutions('kenshio', 'rejected')[0]?.rationale).toContain('审批备注：风格不合适');
  });
});
