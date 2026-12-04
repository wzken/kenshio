import { describe, expect, it } from 'vitest';
import {
  discoverOpenAiModels,
  inferModelCatalogEntry,
  type EndpointConfig,
} from '../src/plugins/llm-router/catalog.ts';

const endpoint: EndpointConfig = {
  id: 'gw',
  protocol: 'openai',
  baseUrl: 'https://gateway.example/v1',
  apiKey: 'sk-test',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('OpenAI-compatible model discovery', () => {
  it('accepts { data }, { models } and a top-level array', async () => {
    const shapes: unknown[] = [
      { data: [{ id: 'a' }] },
      { models: [{ id: 'b' }] },
      [{ id: 'c' }],
      { data: { models: [{ id: 'd' }] } },
    ];
    for (const shape of shapes) {
      const entries = await discoverOpenAiModels(
        endpoint,
        (async () => jsonResponse(shape)) as typeof fetch,
      );
      expect(entries.map((entry) => entry.modelId)).toHaveLength(1);
    }
  });

  it('retries /v1/models when the root endpoint returns 404 and base lacks /v1', async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      if (urls.length === 1) return jsonResponse({ error: 'not found' }, 404);
      return jsonResponse({ data: [{ id: 'retried-model' }] });
    }) as typeof fetch;
    const entries = await discoverOpenAiModels({ ...endpoint, baseUrl: 'https://gateway.example' }, fetchImpl);
    expect(urls).toEqual([
      'https://gateway.example/models',
      'https://gateway.example/v1/models',
    ]);
    expect(entries[0]?.uid).toBe('gw/retried-model');
  });

  it('does not retry /v1 when the base already contains /v1', async () => {
    const urls: string[] = [];
    await expect(
      discoverOpenAiModels(endpoint, (async (input: RequestInfo | URL) => {
        urls.push(String(input));
        return jsonResponse({ error: 'missing' }, 404);
      }) as typeof fetch),
    ).rejects.toThrow(/404/);
    expect(urls).toEqual(['https://gateway.example/v1/models']);
  });

  it('returns real upstream metadata for a brand-new model id', async () => {
    const entries = await discoverOpenAiModels(
      endpoint,
      (async () =>
        jsonResponse({
          data: [
            {
              id: 'acme/quantum-9',
              context_window: 131072,
              max_output_tokens: 16384,
              supported_parameters: ['tools', 'response_format', 'reasoning'],
              supported_reasoning_efforts: ['low', 'high'],
              architecture: { input_modalities: ['text', 'image'] },
            },
          ],
        })) as typeof fetch,
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      uid: 'gw/acme/quantum-9',
      contextWindow: 131072,
      maxOutputTokens: 16384,
      supportedParameters: ['tools', 'response_format', 'reasoning'],
      reasoningLevels: ['low', 'high'],
      modalities: ['text', 'image'],
      capabilities: {
        vision: true,
        tools: true,
        jsonMode: true,
        reasoning: true,
        embedding: false,
        decision: false,
      },
    });
  });

  it('accepts the documented context/output aliases', () => {
    const cases: Array<[Record<string, unknown>, number, number]> = [
      [{ context_length: 32000, max_output_tokens: 4096 }, 32000, 4096],
      [{ context_window: 64000, maxOutputTokens: 8192 }, 64000, 8192],
      [{ max_model_len: 96000, outputTokenLimit: 12288 }, 96000, 12288],
      [{ inputTokenLimit: 128000, output_token_limit: 16384 }, 128000, 16384],
      [{ input_token_limit: 192000, max_completion_tokens: 24576 }, 192000, 24576],
    ];
    for (const [meta, contextWindow, maxOutputTokens] of cases) {
      const entry = inferModelCatalogEntry('gw', 'brand-new-model', meta);
      expect(entry.contextWindow, JSON.stringify(meta)).toBe(contextWindow);
      expect(entry.maxOutputTokens, JSON.stringify(meta)).toBe(maxOutputTokens);
    }
  });
});

describe('capability inference from upstream metadata', () => {
  it('reads OpenRouter-style architecture / supported_parameters', () => {
    const entry = inferModelCatalogEntry('gw', 'some-org/mystery-model', {
      architecture: { input_modalities: ['text', 'image'] },
      supported_parameters: ['tools', 'response_format', 'reasoning'],
      context_length: 200000,
    });
    expect(entry.capabilities).toMatchObject({
      vision: true,
      tools: true,
      jsonMode: true,
      reasoning: true,
      embedding: false,
      decision: false,
    });
    expect(entry.contextWindow).toBe(200000);
  });

  it('lets upstream capabilities override optimistic name heuristics', () => {
    const entry = inferModelCatalogEntry('gw', 'gemini-3-pro-preview', {
      modalities: ['text'],
      supported_parameters: [],
      capabilities: { vision: false, tools: false, decision: false },
    });
    expect(entry.capabilities.vision).toBe(false);
    expect(entry.capabilities.tools).toBe(false);
  });

  it('keeps declared reasoning levels and modalities even when the name is unknown', () => {
    const entry = inferModelCatalogEntry('gw', 'vendor/unknown-2027', {
      context_length: 1000000,
      max_output_tokens: 64000,
      supported_parameters: ['tools', 'reasoning'],
      reasoningLevels: ['minimal', 'low', 'medium', 'high'],
      modalities: ['text', 'image', 'audio'],
    });
    expect(entry.contextWindow).toBe(1000000);
    expect(entry.maxOutputTokens).toBe(64000);
    expect(entry.supportedParameters).toEqual(['tools', 'reasoning']);
    expect(entry.reasoningLevels).toEqual(['minimal', 'low', 'medium', 'high']);
    expect(entry.modalities).toEqual(['text', 'image', 'audio']);
    expect(entry.capabilities).toMatchObject({
      vision: true,
      tools: true,
      reasoning: true,
    });
  });

  it('reads Gemini supportedGenerationMethods for embedding and decision', () => {
    const embedding = inferModelCatalogEntry('gem', 'gemini-embedding-001', {
      supportedGenerationMethods: ['embedContent'],
      inputTokenLimit: 2048,
    });
    expect(embedding.capabilities.embedding).toBe(true);
    expect(embedding.capabilities.decision).toBe(false);

    const decision = inferModelCatalogEntry('gem', 'gemini-decision-1', {
      supportedGenerationMethods: ['decide'],
    });
    expect(decision.capabilities.decision).toBe(true);
    expect(decision.capabilities.tools).toBe(false);
    expect(decision.capabilities.jsonMode).toBe(false);
  });

  it('recognizes decision / Jev capability from explicit metadata', () => {
    const entry = inferModelCatalogEntry('gw', 'choice-1', {
      capabilities: { decision: true },
    });
    expect(entry.capabilities.decision).toBe(true);
    expect(entry.capabilities.tools).toBe(false);
  });
});

describe('name heuristics for newer models', () => {
  it('covers deepseek / gemini / gemma / qwen / claude / kimi / glm', () => {
    const reasoning = ['deepseek-v4', 'deepseek-flash', 'gemini-3-pro', 'qwen3-32b', 'claude-5-sonnet', 'kimi-k2', 'glm-4.5'];
    for (const modelId of reasoning) {
      expect(inferModelCatalogEntry('gw', modelId).capabilities.reasoning, modelId).toBe(true);
    }
    const vision = ['gemini-3-pro', 'gemma-4-27b', 'gemma4', 'qwen3-vl-32b', 'claude-5-opus'];
    for (const modelId of vision) {
      expect(inferModelCatalogEntry('gw', modelId).capabilities.vision, modelId).toBe(true);
    }
    expect(inferModelCatalogEntry('gw', 'deepseek-v4').capabilities.vision).toBe(false);
    expect(inferModelCatalogEntry('gw', 'glm-4.5').capabilities.vision).toBe(false);
  });

  it('detects Jev / decision model names', () => {
    for (const modelId of ['gemini-decision-1', 'typesafe/jev', 'jev-1', 'my-decision-1']) {
      expect(inferModelCatalogEntry('gw', modelId).capabilities.decision, modelId).toBe(true);
    }
    expect(inferModelCatalogEntry('gw', 'gpt-4o-mini').capabilities.decision).toBe(false);
  });

  it('keeps embedding models out of vision/tools/decision', () => {
    const entry = inferModelCatalogEntry('gw', 'qwen3-embedding-8b');
    expect(entry.capabilities).toMatchObject({
      embedding: true,
      vision: false,
      tools: false,
      decision: false,
    });
  });
});
