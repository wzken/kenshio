import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from '../src/contracts.ts';
import * as loggingPlugin from '../src/plugins/logging/index.ts';
import {
  callOpenAiEmbed,
  callOpenAiChat,
  HttpStatusError,
  LLM_ERROR_CODES,
  LlmRequestError,
  UpstreamStreamError,
} from '../src/plugins/llm-router/openai-driver.ts';

describe('llm-router error redaction', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const raw =
    'Incorrect API key provided: sk-live-123456. Authorization: Bearer bearer-secret-789. ' +
    'x-api-key: anthropic-secret';

  it('redacts API keys and bearer credentials in HTTP error messages and bodies', () => {
    const error = new HttpStatusError(401, raw);
    expect(error.code).toBe(LLM_ERROR_CODES.AUTH);
    for (const secret of ['sk-live-123456', 'bearer-secret-789', 'anthropic-secret']) {
      expect(error.message).not.toContain(secret);
      expect(error.body).not.toContain(secret);
    }
    expect(error.message).toContain('[REDACTED]');
  });

  it('redacts transport and in-stream protocol errors at the shared error boundary', () => {
    const transport = new LlmRequestError(`Upstream transport failed: ${raw}`, {
      code: LLM_ERROR_CODES.TRANSPORT,
    });
    const stream = new UpstreamStreamError(`OpenAI stream error: ${raw}`, LLM_ERROR_CODES.SERVER, false);
    for (const error of [transport, stream]) {
      expect(error.message).not.toContain('sk-live-123456');
      expect(error.message).not.toContain('bearer-secret-789');
    }
  });

  it('removes exact endpoint credentials from HTTP, transport, and stream errors plus log output', async () => {
    const apiKey = 'opaque-live-credential';
    const accessToken = 'access-live-credential';
    const customHeader = 'custom-header-credential';
    const endpoint = {
      id: 'secure',
      protocol: 'openai' as const,
      baseUrl: 'https://gateway.example',
      apiKey,
      accessToken,
      headers: { 'x-organization-secret': customHeader },
    };
    const call = (fetchImpl: typeof fetch, onDelta?: (chunk: { text?: string }) => void) =>
      callOpenAiChat({
        endpoint,
        modelId: 'secure-model',
        modelUid: 'secure/secure-model',
        task: 'chat',
        sessionId: 'session',
        messages: [{ role: 'user', content: 'hello' }],
        params: {},
        quirks: {},
        capabilities: { vision: false, tools: false, jsonMode: false, reasoning: false, embedding: false },
        fetchImpl,
        ...(onDelta ? { onDelta } : {}),
      });

    const httpError = await call(async () => new Response(
      `Incorrect API key provided: ${apiKey}. Token: ${accessToken}. Header: ${customHeader}.`,
      { status: 401 },
    )).catch((error: unknown) => error);
    expect(httpError).toBeInstanceOf(HttpStatusError);

    const transportError = await call(async () => {
      throw new Error(`socket closed for ${apiKey} / ${customHeader}`);
    }).catch((error: unknown) => error);
    expect(transportError).toBeInstanceOf(LlmRequestError);

    const streamError = await call(async () => new Response(
      `data: ${JSON.stringify({ error: { message: `rejected ${accessToken}` } })}\n\n`,
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    ), () => {}).catch((error: unknown) => error);
    expect(streamError).toBeInstanceOf(UpstreamStreamError);

    const embedError = await callOpenAiEmbed({
      endpoint,
      modelId: 'secure-embed',
      inputs: ['hello'],
      fetchImpl: async () => {
        throw new Error(`embed socket closed for ${apiKey} / ${accessToken}`);
      },
    }).catch((error: unknown) => error);
    expect(embedError).toBeInstanceOf(LlmRequestError);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-redact-'));
    const ctx = new Context();
    const logged: string[] = [];
    const consoleError = vi.spyOn(console, 'error').mockImplementation((line) => {
      logged.push(String(line));
    });
    try {
      await ctx.plugin(loggingPlugin, { dataDir: dir, defaultLevel: 'error' });
      ctx.logs.forPlugin('llm-router').error('upstream failed', httpError);
      ctx.logs.forPlugin('llm-router').error('transport failed', transportError);
      ctx.logs.forPlugin('llm-router').error('stream failed', streamError);

      for (const secret of [apiKey, accessToken, customHeader]) {
        expect((httpError as HttpStatusError).message).not.toContain(secret);
        expect((httpError as HttpStatusError).body).not.toContain(secret);
        expect((transportError as Error).message).not.toContain(secret);
        expect((streamError as Error).message).not.toContain(secret);
        expect((embedError as Error).message).not.toContain(secret);
        expect(logged.join('\n')).not.toContain(secret);
      }
      expect((httpError as HttpStatusError).body).toContain('[REDACTED]');
      expect(logged.join('\n')).toContain('[REDACTED]');
    } finally {
      consoleError.mockRestore();
      await ctx.root.fiber.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
