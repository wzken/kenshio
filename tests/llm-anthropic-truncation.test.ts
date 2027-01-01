import { expect, it, onTestFinished, vi } from 'vitest';
import { Context } from '../src/contracts.ts';
import { LlmRouterService } from '../src/plugins/llm-router.ts';

it('Anthropic 仅工具流被截断后不重试、不切候选，也不把主模型记为空响应故障', async () => {
  const ctx = new Context();
  onTestFinished(() => ctx.root.fiber.dispose());
  const frames = [
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't', name: 'demo', input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"unfinished' } },
    { type: 'message_delta', delta: { stop_reason: 'max_tokens' } },
  ];
  const fetchImpl = vi.fn(async () => new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } }));
  const router = new LlmRouterService(ctx, { fetchImpl, retryCount: 1, retryBaseDelayMs: 0, endpointsConfig: {
    endpoints: [{ id: 'ep', protocol: 'anthropic', baseUrl: 'https://fixture.invalid' }],
    roles: { chat: { primary: 'ep/main', fallback: 'ep/backup' } },
  } });
  const onDelta = vi.fn();
  for (let i = 1; i <= 2; i++) {
    await expect(router.chat({ task: 'chat', sessionId: 's', messages: [{ role: 'user', content: 'demo' }], onDelta }))
      .rejects.toMatchObject({ sawEffectiveFrame: true, retryable: false, code: 'UNKNOWN' });
    expect(fetchImpl).toHaveBeenCalledTimes(i);
  }
  expect(onDelta).not.toHaveBeenCalled();
  expect(router.resolveModelInfo('chat').uid).toBe('ep/main');
});
