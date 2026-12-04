import { describe, expect, it } from 'vitest';
import { Context } from '../src/contracts.ts';
import * as llmRouterPlugin from '../src/plugins/llm-router.ts';
import type { EndpointProtocol, ModelCatalogEntry } from '../src/plugins/llm-router.ts';

interface ProtocolCase {
  protocol: EndpointProtocol;
  response: unknown;
  payloadField: string;
  payloadPath?: string[];
}

const CASES: ProtocolCase[] = [
  {
    protocol: 'openai',
    response: { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] },
    payloadField: 'max_tokens',
  },
  {
    protocol: 'gemini',
    response: { candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] },
    payloadField: 'maxOutputTokens',
    payloadPath: ['generationConfig'],
  },
  {
    protocol: 'anthropic',
    response: { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' },
    payloadField: 'max_tokens',
  },
  {
    protocol: 'ollama',
    response: { message: { content: 'ok' }, done: true },
    payloadField: 'num_predict',
    payloadPath: ['options'],
  },
];

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function outputValue(body: Record<string, unknown>, testCase: ProtocolCase): unknown {
  let node: unknown = body;
  for (const key of testCase.payloadPath ?? []) {
    node = (node as Record<string, unknown> | undefined)?.[key];
  }
  return (node as Record<string, unknown> | undefined)?.[testCase.payloadField];
}

async function capturePayload(
  testCase: ProtocolCase,
  catalog: Partial<ModelCatalogEntry>,
  roleParams: Record<string, unknown> | undefined,
): Promise<Record<string, unknown>> {
  const bodies: Array<Record<string, unknown>> = [];
  const ctx = new Context();
  const entry: ModelCatalogEntry = {
    uid: 'ep/model',
    endpointId: 'ep',
    modelId: 'model',
    capabilities: {
      vision: false,
      tools: false,
      jsonMode: false,
      reasoning: testCase.protocol === 'anthropic',
      embedding: false,
    },
    quirks: {},
    ...catalog,
  };
  try {
    await ctx.plugin(llmRouterPlugin, {
      retryCount: 0,
      endpointsConfig: {
        endpoints: [{
          id: 'ep',
          protocol: testCase.protocol,
          baseUrl: 'https://gateway.example',
          apiKey: 'test-key',
        }],
        roles: {
          chat: {
            primary: 'ep/model',
            ...(roleParams ? { params: roleParams } : {}),
          },
        },
      },
      catalog: { 'ep/model': entry },
      fetchImpl: async (_input, init) => {
        bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return jsonResponse(testCase.response);
      },
    });
    const result = await ctx.llm.chat({
      task: 'chat',
      sessionId: 'session',
      systemPrompt: 'test',
      messages: [{ role: 'user', content: 'hello' }],
    });
    expect(result.text).toBe('ok');
    expect(bodies).toHaveLength(1);
    return bodies[0]!;
  } finally {
    await ctx.root.fiber.dispose();
  }
}

describe('discovered maxOutputTokens enforcement', () => {
  for (const testCase of CASES) {
    it(`${testCase.protocol} caps an explicit oversized maxTokens`, async () => {
      const body = await capturePayload(
        testCase,
        { maxOutputTokens: 96 },
        { maxTokens: 4096 },
      );
      expect(outputValue(body, testCase)).toBe(96);
    });
  }

  it('keeps an explicit lower maxTokens and caps the non-explicit system default', async () => {
    const lower = await capturePayload(CASES[0]!, { maxOutputTokens: 96 }, { maxTokens: 32 });
    expect(outputValue(lower, CASES[0]!)).toBe(32);

    const fallback = await capturePayload(CASES[0]!, { maxOutputTokens: 96 }, undefined);
    expect(outputValue(fallback, CASES[0]!)).toBe(96);
  });

  it('caps Anthropic max_tokens after a thinking-budget bump and omits unusable thinking', async () => {
    const capped = await capturePayload(
      CASES[2]!,
      { maxOutputTokens: 1500 },
      { maxTokens: 4096, reasoningEffort: 'high' },
    );
    expect(capped.max_tokens).toBe(1500);
    expect(capped.thinking).toBeUndefined();

    const roomy = await capturePayload(
      CASES[2]!,
      { maxOutputTokens: 8192 },
      { maxTokens: 512, reasoningEffort: 'low' },
    );
    expect(roomy.max_tokens).toBe(2048);
    expect(roomy.thinking).toEqual({ type: 'enabled', budget_tokens: 1024 });
  });
});
