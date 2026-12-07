import { describe, expect, it, vi } from 'vitest';
import { createChatPriorityGate } from '../src/plugins/llm-router/priority-gate.ts';

describe('LLM priority gate', () => {
  it('does not queue interactive calls, serializes background calls and yields while interactive is active', async () => {
    const gate = createChatPriorityGate();
    const events: string[] = [];
    const interactive = Promise.withResolvers<void>();
    const firstBackground = Promise.withResolvers<void>();
    const active = gate({}, () => interactive.promise);
    const first = gate({ priority: 'background' }, async () => {
      events.push('background 1');
      await firstBackground.promise;
    });
    const second = gate({ priority: 'background' }, async () => { events.push('background 2'); });
    await gate({}, async () => { events.push('interactive 2'); });
    expect(events).toEqual(['interactive 2']);
    interactive.resolve();
    await active;
    expect(events).toEqual(['interactive 2', 'background 1']);
    await gate({}, async () => { events.push('interactive 3'); });
    firstBackground.resolve();
    await Promise.all([first, second]);
    expect(events).toEqual(['interactive 2', 'background 1', 'interactive 3', 'background 2']);
  });

  it('starts after ten seconds despite continued interactive activity and aborts queued requests', async () => {
    vi.useFakeTimers();
    try {
      const gate = createChatPriorityGate();
      const interactive = Promise.withResolvers<void>();
      const active = gate({}, () => interactive.promise);
      const controller = new AbortController();
      const cancelled = vi.fn(async () => {});
      const queued = gate({ priority: 'background', signal: controller.signal }, cancelled);
      const rejected = expect(queued).rejects.toThrow('cancelled');
      controller.abort(new Error('cancelled'));
      await rejected;
      const run = vi.fn(async () => {});
      const deferred = gate({ priority: 'background' }, run);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(run).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await deferred;
      expect(run).toHaveBeenCalledOnce();
      expect(cancelled).not.toHaveBeenCalled();
      interactive.resolve();
      await active;
    } finally {
      vi.useRealTimers();
    }
  });
});
