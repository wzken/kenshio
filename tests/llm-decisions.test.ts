import { describe, expect, it } from 'vitest';
import { Context, type LlmUsage } from '../src/contracts.ts';
import * as llmRouterPlugin from '../src/plugins/llm-router.ts';
import { isDecisionModel } from '../src/plugins/llm-router/decisions-driver.ts';
import type { EndpointsFileConfig } from '../src/plugins/llm-router.ts';

/**
 * Gemini Decisions API（gemini-decision-1）接入 judge 的回归。
 *
 * 参考 AI Studio 的 gemini-decision-1 / Decisions API 文档：
 * - POST {base}/v1beta/decisions，body {model, input, questions}
 * - questions: noul（是/否概率 0.01–0.99）、choice（criteria 对象）、score（criteria 数组，0 起编号）
 * - 响应 answers[key] 带 noul/choice/score + confidence + probabilities，usage 只计输入
 */

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function makeConfig(overrides: Partial<EndpointsFileConfig['roles']> = {}): EndpointsFileConfig {
  return {
    endpoints: [
      { id: 'gem', protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com', apiKey: 'gk' },
    ],
    roles: {
      judge: { primary: 'gem/gemini-decision-1' },
      ...overrides,
    },
  };
}

describe('Gemini Decisions driver (gemini-decision-1)', () => {
  it('detects decision model ids across Gemini / Jev / capability flag', () => {
    expect(isDecisionModel('gemini-decision-1')).toBe(true);
    expect(isDecisionModel('models/gemini-decision-2')).toBe(true);
    expect(isDecisionModel('typesafe/jev')).toBe(true);
    expect(isDecisionModel('jev-1')).toBe(true);
    expect(isDecisionModel('any-jev-gateway')).toBe(true);
    expect(isDecisionModel('my-decision-model')).toBe(true);
    expect(isDecisionModel('gemini-3.1-flash-lite')).toBe(false);
    expect(isDecisionModel('gpt-4o-mini')).toBe(false);
    expect(isDecisionModel('custom-jedge', { capabilities: { decision: true } } as never)).toBe(true);
  });

  it('maps judge questions to the decisions payload and answers back to JudgeAnswer', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown>; key: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({
        url,
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        key: headers.get('x-goog-api-key') ?? '',
      });
      return jsonResponse({
        answers: {
          damaged: { type: 'noul', noul: 0.97, confidence: 0.98 },
          queue: {
            type: 'choice',
            choice: 'replacements',
            probabilities: { billing: 0.02, replacements: 0.9, general: 0.08 },
            confidence: 0.9,
          },
          severity: {
            type: 'score',
            score: 1.12,
            probabilities: { 0: 0.1, 1: 0.68, 2: 0.22 },
            legend: ['cosmetic', 'workaround', 'blocked'],
            confidence: 0.74,
          },
        },
        usage: { total_input_tokens: 123, total_output_tokens: 0 },
      });
    };

    const ctx = new Context();
    const usages: LlmUsage[] = [];
    ctx.on('llm/usage', (usage) => usages.push(usage));
    await ctx.plugin(llmRouterPlugin, { endpointsConfig: makeConfig(), fetchImpl: mockFetch, retryBaseDelayMs: 0 });

    const answers = await ctx.llm.judge({
      state: 'The blue mug arrived cracked.',
      questions: {
        damaged: { kind: 'boolean', instruction: 'Did the item arrive damaged?' },
        queue: {
          kind: 'choice',
          instruction: 'Which support queue should handle this message?',
          criteria: { billing: 'Payments', replacements: 'Damaged items', general: 'Other' },
        },
        severity: {
          kind: 'score',
          instruction: 'How severe is this issue?',
          criteria: ['cosmetic', 'workaround available', 'fully blocked'],
        },
      },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://generativelanguage.googleapis.com/v1beta/decisions');
    expect(calls[0]!.key).toBe('gk');
    expect(calls[0]!.body).toMatchObject({
      model: 'gemini-decision-1',
      input: 'The blue mug arrived cracked.',
      questions: {
        damaged: { type: 'noul', instructions: 'Did the item arrive damaged?' },
        queue: {
          type: 'choice',
          instructions: 'Which support queue should handle this message?',
          criteria: { billing: 'Payments', replacements: 'Damaged items', general: 'Other' },
        },
        severity: {
          type: 'score',
          instructions: 'How severe is this issue?',
          criteria: ['cosmetic', 'workaround available', 'fully blocked'],
        },
      },
    });

    expect(answers.damaged).toEqual({ kind: 'boolean', probability: 0.97 });
    expect(answers.queue).toEqual({
      kind: 'choice',
      choice: 'replacements',
      confidence: 0.9,
      probabilities: { billing: 0.02, replacements: 0.9, general: 0.08 },
    });
    // API 的 score 从 0 编号，contract 是 1..N：1.12 → 2.12
    expect(answers.severity).toEqual({ kind: 'score', score: 2.12, confidence: 0.74 });

    expect(usages).toHaveLength(1);
    expect(usages[0]).toMatchObject({ modelUid: 'gem/gemini-decision-1', task: 'judge', promptTokens: 123, completionTokens: 0 });
    await ctx.root.fiber.dispose();
  });

  it('derives a weighted score when only per-level probabilities are returned', async () => {
    const mockFetch: typeof fetch = async () =>
      jsonResponse({
        answers: { severity: { type: 'score', probabilities: { 0: 0.1, 1: 0.7, 2: 0.2 }, confidence: 0.8 } },
      });
    const ctx = new Context();
    await ctx.plugin(llmRouterPlugin, { endpointsConfig: makeConfig(), fetchImpl: mockFetch, retryBaseDelayMs: 0 });
    ctx.root.fiber.dispose();
    const answers = await ctx.llm.judge({
      state: 'x',
      questions: { severity: { kind: 'score', instruction: 'rate', criteria: ['low', 'mid', 'high'] } },
    });
    // 加权期望 0*0.1+1*0.7+2*0.2 = 1.1 → +1 = 2.1
    expect(answers.severity).toMatchObject({ kind: 'score', score: 2.1, confidence: 0.8 });
  });

  it('falls back to the chat-judge path when the decisions endpoint fails', async () => {
    const fetched: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      fetched.push(url);
      if (url.endsWith('/decisions')) return jsonResponse({ error: { message: 'internal' } }, 500);
      return jsonResponse({
        candidates: [
          { content: { parts: [{ text: '{"urgent":{"probability":0.9}}' }] } },
        ],
      });
    };
    const ctx = new Context();
    await ctx.plugin(llmRouterPlugin, {
      endpointsConfig: makeConfig({ judge: { primary: 'gem/gemini-decision-1', fallback: 'gem/gemini-3.1-flash-lite' } }),
      fetchImpl: mockFetch,
      retryBaseDelayMs: 0,
    });
    ctx.root.fiber.dispose();

    const answers = await ctx.llm.judge({
      state: 'help me',
      questions: { urgent: { kind: 'boolean', instruction: 'Is this urgent?' } },
    });
    expect(answers.urgent).toEqual({ kind: 'boolean', probability: 0.9 });
    expect(fetched[0]).toContain('/decisions');
    expect(fetched.some((url) => url.includes('gemini-3.1-flash-lite:generateContent'))).toBe(true);
  });


  it('calls an OpenAI-compatible Decisions API for typesafe/jev with Bearer auth', async () => {
    const calls: Array<{ url: string; auth: string; body: Record<string, unknown> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        auth: headers.get('authorization') ?? '',
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return jsonResponse({
        answers: { urgent: { type: 'noul', noul: 0.93, confidence: 0.97 } },
        usage: { input_tokens: 42, output_tokens: 0 },
      });
    };
    const config: EndpointsFileConfig = {
      endpoints: [
        { id: 'jev', protocol: 'openai', baseUrl: 'https://api.typesafe.ai/v1', apiKey: 'jk' },
      ],
      roles: { judge: { primary: 'jev/typesafe/jev' } },
    };
    const ctx = new Context();
    const usages: LlmUsage[] = [];
    ctx.on('llm/usage', (usage) => usages.push(usage));
    await ctx.plugin(llmRouterPlugin, { endpointsConfig: config, fetchImpl: mockFetch, retryBaseDelayMs: 0 });

    const answers = await ctx.llm.judge({
      state: 'server is down',
      questions: { urgent: { kind: 'boolean', instruction: 'Is this urgent?' } },
    });

    expect(answers.urgent).toEqual({ kind: 'boolean', probability: 0.93 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.typesafe.ai/v1/decisions');
    expect(calls[0]!.auth).toBe('Bearer jk');
    expect(calls[0]!.body).toMatchObject({
      model: 'typesafe/jev',
      input: 'server is down',
      questions: { urgent: { type: 'noul', instructions: 'Is this urgent?' } },
    });
    expect(usages[0]).toMatchObject({ modelUid: 'jev/typesafe/jev', promptTokens: 42 });
    await ctx.root.fiber.dispose();
  });

  it('falls back from a failing Jev decision model to a normal LLM judge', async () => {
    const fetched: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      fetched.push(url);
      if (url.endsWith('/decisions')) {
        return jsonResponse({ error: { message: 'upstream unavailable' } }, 503);
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      // 普通 LLM 必须走 judge.ts 的结构化 JSON Prompt，而不是 /decisions。
      expect(Array.isArray(body.messages)).toBe(true);
      expect(JSON.stringify(body)).toContain('strict structured judge');
      return jsonResponse({
        choices: [{ message: { content: '{"urgent":{"probability":0.88}}' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
      });
    };
    const config: EndpointsFileConfig = {
      endpoints: [
        { id: 'jev', protocol: 'openai', baseUrl: 'https://api.typesafe.ai/v1', apiKey: 'jk' },
        { id: 'llm', protocol: 'openai', baseUrl: 'https://llm.example/v1', apiKey: 'lk' },
      ],
      roles: { judge: { primary: 'jev/typesafe/jev', fallback: 'llm/gpt-4o-mini' } },
    };
    const ctx = new Context();
    await ctx.plugin(llmRouterPlugin, { endpointsConfig: config, fetchImpl: mockFetch, retryBaseDelayMs: 0 });

    const answers = await ctx.llm.judge({
      state: 'help me',
      questions: { urgent: { kind: 'boolean', instruction: 'Is this urgent?' } },
    });

    expect(answers.urgent).toEqual({ kind: 'boolean', probability: 0.88 });
    expect(fetched[0]).toBe('https://api.typesafe.ai/v1/decisions');
    expect(fetched[1]).toBe('https://llm.example/v1/chat/completions');
    await ctx.root.fiber.dispose();
  });

  it('propagates aborts instead of silently falling back', async () => {
    const mockFetch: typeof fetch = async () => {
      throw Object.assign(new Error('aborted by caller'), { name: 'AbortError' });
    };
    const ctx = new Context();
    await ctx.plugin(llmRouterPlugin, { endpointsConfig: makeConfig(), fetchImpl: mockFetch, retryBaseDelayMs: 0 });
    ctx.root.fiber.dispose();
    const controller = new AbortController();
    controller.abort();
    await expect(
      ctx.llm.judge({
        state: 'x',
        signal: controller.signal,
        questions: { ok: { kind: 'boolean', instruction: 'ok?' } },
      }),
    ).rejects.toThrow();
  });
});
