import { afterEach, describe, expect, it } from 'vitest';
import { Context, type ChatResult, type LlmService } from '../src/contracts.ts';
import * as llmRouterPlugin from '../src/plugins/llm-router/index.ts';
import type { ModelCatalogEntry } from '../src/plugins/llm-router/catalog.ts';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function entry(
  uid: string,
  endpointId: string,
  modelId: string,
  vision: boolean,
): ModelCatalogEntry {
  return {
    uid,
    endpointId,
    modelId,
    capabilities: {
      vision,
      tools: true,
      jsonMode: false,
      reasoning: false,
      embedding: false,
    },
    quirks: {},
  };
}

describe('llm-router image caption fallback', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  it('hot-enables captioning for non-vision targets and accepts an endpoint id as provider', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      bodies.push(body);
      if (body.model === 'see') {
        return jsonResponse({
          choices: [{ message: { role: 'assistant', content: '一只橘猫趴在窗台上。' } }],
        });
      }
      return jsonResponse({
        choices: [{ message: { role: 'assistant', content: '图片里是一只橘猫。' } }],
      });
    };

    const ctx = new Context();
    await ctx.plugin(llmRouterPlugin, {
      fetchImpl: mockFetch,
      retryCount: 0,
      endpointsConfig: {
        endpoints: [
          { id: 'text', protocol: 'openai', baseUrl: 'https://text.example/v1' },
          { id: 'vision', protocol: 'openai', baseUrl: 'https://vision.example/v1' },
        ],
        roles: { chat: { primary: 'text/plain' } },
      },
      catalog: {
        'text/plain': entry('text/plain', 'text', 'plain', false),
        'vision/see': entry('vision/see', 'vision', 'see', true),
      },
      imageCaption: false,
    });
    cleanups.push(() => ctx.root.fiber.dispose());
    const router = ctx.get('llm') as LlmService;

    router.updateConfig?.({
      imageCaption: true,
      defaultImageCaptionProviderId: 'vision',
      imageCaptionPrompt: '请用中文描述这张图片。',
    });
    const result: ChatResult = await router.chat({
      task: 'chat',
      sessionId: 'private:u1',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: '看看这张图' },
          { type: 'image', url: 'https://images.example/cat.png' },
        ],
      }],
    });

    expect(result.text).toBe('图片里是一只橘猫。');
    expect(bodies).toHaveLength(2);
    const visionBody = bodies.find((body) => body.model === 'see');
    expect(JSON.stringify(visionBody)).toContain('请用中文描述这张图片。');
    expect(JSON.stringify(visionBody)).toContain('https://images.example/cat.png');
    const targetBody = bodies.find((body) => body.model === 'plain');
    expect(JSON.stringify(targetBody)).toContain('[图片描述] 一只橘猫趴在窗台上。');
    expect(JSON.stringify(targetBody)).not.toContain('image_url');

    router.updateConfig?.({ imageCaption: false });
    bodies.length = 0;
    await router.chat({
      task: 'chat',
      sessionId: 'private:u1',
      messages: [{
        role: 'user',
        content: [{ type: 'image', url: 'https://images.example/cat-2.png' }],
      }],
    });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.model).toBe('plain');
    expect(JSON.stringify(bodies[0])).toContain('[图片]');
  });

  it('falls back to a placeholder when the configured vision call fails', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      bodies.push(body);
      if (body.model === 'see') {
        return jsonResponse({ error: { message: 'vision unavailable' } }, 500);
      }
      return jsonResponse({ choices: [{ message: { role: 'assistant', content: '降级回复' } }] });
    };

    const ctx = new Context();
    await ctx.plugin(llmRouterPlugin, {
      fetchImpl: mockFetch,
      retryCount: 0,
      endpointsConfig: {
        endpoints: [
          { id: 'text', protocol: 'openai', baseUrl: 'https://text.example/v1' },
          { id: 'vision', protocol: 'openai', baseUrl: 'https://vision.example/v1' },
        ],
        roles: { chat: { primary: 'text/plain' } },
      },
      catalog: {
        'text/plain': entry('text/plain', 'text', 'plain', false),
        'vision/see': entry('vision/see', 'vision', 'see', true),
      },
      imageCaption: true,
      defaultImageCaptionProviderId: 'vision/see',
    });
    cleanups.push(() => ctx.root.fiber.dispose());

    const result = await ctx.llm.chat({
      task: 'chat',
      sessionId: 'private:u2',
      messages: [{
        role: 'user',
        content: [{ type: 'image', url: 'https://images.example/fail.png' }],
      }],
    });

    expect(result.text).toBe('降级回复');
    const targetBody = bodies.find((body) => body.model === 'plain');
    expect(JSON.stringify(targetBody)).toContain('[图片]');
    expect(JSON.stringify(targetBody)).not.toContain('image_url');
  });
});
