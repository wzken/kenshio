import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  PlatformManager,
  StorageService,
  UnifiedMessageEvent,
} from '../src/contracts.ts';
import { DEFAULT_ACTOR_DEBOUNCE_MS } from '../src/engine/actor.ts';
import { impulseFromEvent } from '../src/engine/scope.ts';
import { createKernel } from '../src/kernel.ts';
import type { InboundEnricherOptions } from '../src/runtime/media-ingest.ts';

const captured = vi.hoisted(() => ({
  actorOptions: undefined as unknown,
  platformOptions: undefined as unknown,
  enricherOptions: undefined as unknown,
  turnRunnerOptions: undefined as unknown,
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

vi.mock('../src/engine/turn-runner.ts', async () => {
  const actual = await vi.importActual<typeof import('../src/engine/turn-runner.ts')>(
    '../src/engine/turn-runner.ts',
  );
  return {
    ...actual,
    createTurnRunner: ((options) => {
      captured.turnRunnerOptions = options;
      return actual.createTurnRunner(options);
    }) as typeof actual.createTurnRunner,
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
      expect(captured.actorOptions).toMatchObject({ debounceMs: expect.any(Function) });
      const debounceMs = (captured.actorOptions as { debounceMs: () => number }).debounceMs;
      expect(debounceMs()).toBe(800);

      const storage = ctx.get('storage') as StorageService;
      expect((captured.platformOptions as { db?: unknown }).db).toBe(storage.db);

      const platform = ctx.get('platform') as PlatformManager;
      const calls: string[] = [];
      const unregister = platform.registerAdapter({
        id: 'wire-test',
        network: 'qq',
        capabilities: {
          streaming: false,
          quote: false,
          forward: false,
          segmentedReply: false,
          richSegments: false,
          actions: [],
        },
        async send() {},
        async fetchVoiceTranscript(messageId) {
          calls.push(messageId);
          return '兜底转写文本';
        },
      });

      try {
        const fetchVoiceTranscript = (captured.enricherOptions as InboundEnricherOptions).fetchVoiceTranscript;
        expect(fetchVoiceTranscript).toBeTypeOf('function');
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
        const text = await fetchVoiceTranscript!({
          media: { url: 'https://cdn.example.com/voice.amr' },
          impulse: impulseFromEvent(event),
          signal: new AbortController().signal,
        });
        expect(text).toBe('兜底转写文本');
        expect(calls).toEqual(['123']);
        const aborted = AbortSignal.abort();
        await expect(platform.fetchVoiceTranscript('wire-test', '123', aborted)).resolves.toBeUndefined();
        await expect(platform.fetchVoiceTranscript('unregistered', '123', new AbortController().signal)).resolves.toBeUndefined();
        expect(calls).toEqual(['123']);
      } finally {
        unregister();
      }
    } finally {
      await ctx.root.fiber.dispose();
    }
  });

  it('rejects unknown pipeline fields, loads current configuration into Actor/TurnRunner and hot-reloads saves', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-pipeline-config-'));
    tempDirs.push(root);
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const file = path.join(dataDir, 'plugin-configs.json');
    for (const key of ['dataDir', 'unknownField']) {
      const raw = JSON.stringify({ pipeline: { config: { [key]: '/must/not/leak' } } });
      fs.writeFileSync(file, raw);
      await expect(createKernel({ rootDir: root, registerSignalHandlers: false, webuiListen: false })).rejects.toThrow(key);
      expect(fs.readFileSync(file, 'utf8')).toBe(raw);
    }
    fs.writeFileSync(file, JSON.stringify({
      pipeline: {
        enabled: true,
        config: {
          hookTimeoutMs: 1500,
          noPermissionReply: false,
          blockedWords: ['敏感词'],
          safetyReplyText: '已拦截',
          debounceMs: 321,
          maxToolTurns: 3,
          llmTimeoutMs: 5000,
          toolResultMaxChars: 1234,
          wakePrefixes: ['甲'],
          cooldownMs: 250,
          replyPrefix: '[K] ',
          segmentedReply: false,
          forwardThreshold: 600,
          replyWithMention: true,
          displayReasoningText: true,
          showToolUseStatus: false,
          emptyReplyFallback: '兜底',
        },
      },
    }), 'utf8');

    const ctx = await createKernel({
      rootDir: root,
      safeMode: true,
      loadUserPlugins: false,
      registerSignalHandlers: false,
      webuiListen: false,
    });

    try {
      const actorOptions = captured.actorOptions as { debounceMs: () => number };
      const runnerOptions = captured.turnRunnerOptions as {
        config?: Record<string, unknown>;
        getConfig?: () => Record<string, unknown>;
      };
      const expected = {
        hookTimeoutMs: 1500,
        noPermissionReply: false,
        blockedWords: ['敏感词'],
        safetyReplyText: '已拦截',
        debounceMs: 321,
        maxToolTurns: 3,
        llmTimeoutMs: 5000,
        toolResultMaxChars: 1234,
        wakePrefixes: ['甲'],
        cooldownMs: 250,
        replyPrefix: '[K] ',
        segmentedReply: false,
        forwardThreshold: 600,
        replyWithMention: true,
        displayReasoningText: true,
        showToolUseStatus: false,
        emptyReplyFallback: '兜底',
      };
      expect(actorOptions.debounceMs()).toBe(321);
      expect(runnerOptions.config).toMatchObject(expected);
      expect(runnerOptions.config).not.toHaveProperty('dataDir');
      expect(runnerOptions.config).not.toHaveProperty('unknownField');
      expect(runnerOptions.getConfig?.()).toMatchObject(expected);

      const pluginManager = ctx.get('pluginManager') as unknown as {
        savePluginConfig(
          id: string,
          config: Record<string, unknown>,
        ): Promise<{ reloaded: boolean; requiresRestart: boolean }>;
      };
      const result = await pluginManager.savePluginConfig('pipeline', {
        ...(runnerOptions.config ?? {}),
        debounceMs: 0,
        replyPrefix: '',
        segmentedReply: true,
        replyWithMention: false,
        displayReasoningText: false,
        showToolUseStatus: true,
        emptyReplyFallback: '新兜底',
      });
      expect(result).toEqual({ reloaded: true, requiresRestart: false });
      expect(actorOptions.debounceMs()).toBe(0);
      expect(ctx.pipeline.getConfig?.()).toMatchObject({
        debounceMs: 0,
        replyPrefix: '',
        segmentedReply: true,
        replyWithMention: false,
        displayReasoningText: false,
        showToolUseStatus: true,
        emptyReplyFallback: '新兜底',
      });
      expect(runnerOptions.getConfig?.()).toMatchObject({
        debounceMs: 0,
        displayReasoningText: false,
        showToolUseStatus: true,
      });
    } finally {
      await ctx.root.fiber.dispose();
    }
  });
});
