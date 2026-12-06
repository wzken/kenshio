import { Context } from '../../src/contracts.ts';
import * as llmRouter from '../../src/plugins/llm-router/index.ts';
import { createFakeLlm, createLiveHarness } from '../engine/live-harness.ts';

export async function createPromptHarness(
  endpoint: { baseUrl: string; apiKey?: string; headers?: Record<string, string> },
  fetchImpl: typeof fetch,
  modelId = 'deepseek-v4.1-flash',
) {
  const ctx = new Context();
  try {
    await ctx.plugin(llmRouter, {
      endpointsConfig: {
        endpoints: [{ ...endpoint, id: 'prompt-eval', protocol: 'openai' }],
        roles: { chat: { primary: `prompt-eval/${modelId}` } },
      },
      retryCount: 0,
      fetchImpl,
    });
    const h = await createLiveHarness({
      llm: { ...createFakeLlm(), service: ctx.llm },
      references: { replies: { 'fixture-quote': { messageId: 'fixture-quote', senderName: 'Bob', text: '先核对样品编号。' } } },
      runnerConfig: {
        segment4: { datetimeSystemPrompt: false, identifier: true, groupNameDisplay: true, promptPrefix: '{{prompt}}' },
      },
    });
    return {
      ...h,
      async close() {
        try { await h.close(); } finally { await ctx.root.fiber.dispose(); }
      },
    };
  } catch (error) {
    await ctx.root.fiber.dispose();
    throw error;
  }
}
