import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PlatformManager, StorageService, UnifiedMessageEvent } from '../src/contracts.ts';
import { DEFAULT_ACTOR_DEBOUNCE_MS } from '../src/engine/actor.ts';
import { impulseFromEvent } from '../src/engine/scope.ts';
import { createKernel } from '../src/kernel.ts';
import type { InboundEnricherOptions } from '../src/runtime/media-ingest.ts';

const captured = vi.hoisted(() => ({
  actorOptions: undefined as unknown,
  platformOptions: undefined as unknown,
  enricherOptions: undefined as unknown,
}));

vi.mock('../src/engine/actor.ts', async () => {
  const actual = await vi.importActual<typeof import('../src/engine/actor.ts')>('../src/engine/actor.ts');
  return {
    ...actual,
    createActorScheduler: ((options) => {
      captured.actorOptions = options;
      return actual.createActorScheduler(options);
    }) as typeof actual.createActorScheduler,
  };
});

vi.mock('../src/runtime/platform-manager.ts', async () => {
  const actual = await vi.importActual<typeof import('../src/runtime/platform-manager.ts')>(
    '../src/runtime/platform-manager.ts',
  );
  return {
    ...actual,
    createPlatformManager: ((options) => {
      captured.platformOptions = options;
      return actual.createPlatformManager(options);
    }) as typeof actual.createPlatformManager,
  };
});

vi.mock('../src/runtime/media-ingest.ts', async () => {
  const actual = await vi.importActual<typeof import('../src/runtime/media-ingest.ts')>(
    '../src/runtime/media-ingest.ts',
  );
  return {
    ...actual,
    createInboundEnricher: ((options) => {
      captured.enricherOptions = options;
      return actual.createInboundEnricher(options);
    }) as typeof actual.createInboundEnricher,
  };
});

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('P3.4 production wiring', () => {
  it('uses the 800ms actor default, persistent inbound dedupe, and QQ PTT fallback', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-p34-kernel-'));
    tempDirs.push(root);
    const ctx = await createKernel({
      rootDir: root,
      safeMode: true,
      loadUserPlugins: false,
      registerSignalHandlers: false,
      webuiListen: false,
    });

    try {
      expect(DEFAULT_ACTOR_DEBOUNCE_MS).toBe(800);
      expect(captured.actorOptions).toBeUndefined();

      const storage = ctx.get('storage') as StorageService;
      expect((captured.platformOptions as { db?: unknown }).db).toBe(storage.db);

      const platform = ctx.get('platform') as PlatformManager;
      const calls: Array<{ action: string; params?: Record<string, unknown> }> = [];
      const unregister = platform.registerAdapter({
        id: 'wire-test',
        network: 'qq',
        capabilities: {
          streaming: false,
          quote: false,
          forward: false,
          segmentedReply: false,
          richSegments: false,
          actions: ['fetch_ptt_text'],
        },
        async send() {},
        async callRawAction(action, params) {
          calls.push({ action, params });
          return { status: 'ok', retcode: 0, data: { text: '兜底转写文本' } };
        },
      });

      try {
        const fetchPttText = (captured.enricherOptions as InboundEnricherOptions).fetchPttText;
        expect(fetchPttText).toBeTypeOf('function');
        const event: UnifiedMessageEvent = {
          platform: 'wire-test',
          scopeKey: 'qq:group:700',
          chatType: 'group',
          sessionId: 'group:700',
          groupId: '700',
          messageId: '123',
          senderId: 'u1',
          senderName: '小明',
          isAtBot: true,
          isReplyToBot: false,
          text: '[语音]',
          reply: async () => {},
        };
        const text = await fetchPttText!({
          media: { url: 'https://cdn.example.com/voice.amr' },
          impulse: impulseFromEvent(event),
          signal: new AbortController().signal,
        });
        expect(text).toBe('兜底转写文本');
        expect(calls).toEqual([{ action: 'fetch_ptt_text', params: { message_id: 123 } }]);
      } finally {
        unregister();
      }
    } finally {
      await ctx.root.fiber.dispose();
    }
  });
});
