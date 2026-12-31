import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { Context, type ScopeKey } from '../src/contracts.ts';
import { DEFAULT_STOP_GRACE_MS } from '../src/engine/actor.ts';
import * as pipelinePlugin from '../src/engine/pipeline.ts';
import { createProactiveConfigStore } from '../src/ledger/proactive-config.ts';
import { createProactiveFeedback } from '../src/engine/proactive/feedback.ts';
import * as approvalPlugin from '../src/plugins/approval/index.ts';
import * as authPlugin from '../src/plugins/auth.ts';
import * as governancePlugin from '../src/plugins/governance/index.ts';
import * as storagePlugin from '../src/plugins/storage-sqlite/index.ts';
import * as memorySystem from '../src/plugins/memory-system.ts';
import * as conversationCore from '../src/plugins/conversation-core.ts';
import * as platformPlugin from '../src/plugins/platform-runtime.ts';
import * as mediaPlugin from '../src/plugins/media-runtime.ts';
import * as proactivePlugin from '../src/plugins/proactive-runtime.ts';
import * as turnPlugin from '../src/plugins/turn-runtime.ts';
import { createFakeLlm, groupEvent } from './engine/live-harness.ts';

async function mountTurnDependencies(ctx: Context, dataDir: string, debounceMs: number) {
  await ctx.plugin(approvalPlugin, {});
  await ctx.plugin(authPlugin, { adminsPath: path.join(dataDir, 'admins.json') });
  await ctx.plugin(storagePlugin, { dataDir });
  ctx.provide('llm', createFakeLlm().service);
  await ctx.plugin(pipelinePlugin, { debounceMs });
  await ctx.plugin(conversationCore);
  await ctx.plugin(memorySystem);
  await ctx.plugin(governancePlugin, { dataDir });
  await ctx.plugin(platformPlugin);
  await ctx.plugin(mediaPlugin, { dataDir });
}

describe('turn-runtime plugin', () => {
  it.each([true, false])('settles shutdown around a pending reply (adapter finishes in grace: %s)', async (inGrace) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-turn-detach-'));
    const ctx = new Context();
    try {
      await mountTurnDependencies(ctx, dataDir, 0);
      const db = ctx.storage.db;
      const fiber = await ctx.plugin(turnPlugin);
      const started = Promise.withResolvers<void>();
      const receipt = Promise.withResolvers<void>();
      const send = vi.fn(async () => { started.resolve(); await receipt.promise; });
      ctx.platform.registerAdapter({ id: 'onebot', network: 'qq', send,
        capabilities: { streaming: false, quote: false, forward: false, segmentedReply: false, richSegments: false, actions: [] } });
      vi.useFakeTimers();
      const turn = ctx.ingress.submit(groupEvent({ text: '请检查退出处理' }));
      await started.promise;
      const done = fiber.dispose();
      await vi.advanceTimersByTimeAsync(0);
      if (inGrace) receipt.resolve();
      else await vi.advanceTimersByTimeAsync(DEFAULT_STOP_GRACE_MS);
      await done;
      expect(await turn).toMatchObject({ kind: 'turn', result: { status: inGrace ? 'completed' : 'aborted' } });
      expect(db.prepare('SELECT status FROM effect_outbox').pluck().get()).toBe(inGrace ? 'delivered' : 'delivery_unknown');
      expect(db.prepare('SELECT outcome, error FROM turn_traces').get()).toEqual(inGrace
        ? { outcome: 'committed', error: null }
        : { outcome: 'aborted', error: 'shutdown_grace_exceeded' });
      const snapshot = db.serialize();
      receipt.resolve();
      await vi.advanceTimersByTimeAsync(1);
      expect(send).toHaveBeenCalledTimes(1);
      expect(db.serialize()).toEqual(snapshot);
    } finally {
      vi.useRealTimers();
      await ctx.root.fiber.dispose();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('owns ingress registration and drains queued turns on disposal', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-turn-runtime-'));
    const ctx = new Context();
    try {
      await mountTurnDependencies(ctx, dataDir, 30_000);
      const platform = ctx.platform;
      const onInbound = platform.onInbound.bind(platform);
      const detachments: ReturnType<typeof vi.fn>[] = [];
      const observed = vi.spyOn(platform, 'onInbound').mockImplementation((handler) => {
        const detach = vi.fn(onInbound(handler));
        detachments.push(detach);
        return detach;
      });
      const fiber = await ctx.plugin(turnPlugin);
      expect(detachments).toHaveLength(1);
      expect(ctx.get('graph')).toBeDefined();
      expect(ctx.get('effects')).toBeDefined();
      expect(ctx.get('ingress')).toBeDefined();
      const actor = ctx.actor!;
      const unregister = platform.registerAdapter({
        id: 'onebot', network: 'qq',
        capabilities: { streaming: false, quote: false, forward: false, segmentedReply: false, richSegments: false, actions: [] },
        async send() {},
      });
      try {
        const ingress = ctx.ingress;
        const pending = ingress.submit(groupEvent({ text: 'queued message' }));
        await vi.waitFor(() => expect(actor.pending()).toBeGreaterThan(0));
        await fiber.dispose();
        await pending;
        expect(detachments[0]).toHaveBeenCalledTimes(1);
        expect(actor.pending()).toBe(0);
        expect(actor.running()).toBeUndefined();
        expect(ctx.get('actor')).toBeUndefined();
        expect(ctx.get('ingress')).toBeUndefined();
        expect(ctx.get('effects')).toBeUndefined();
        expect(ctx.get('graph')).toBeUndefined();
        const next = await ctx.plugin(turnPlugin);
        expect(ctx.get('actor')).not.toBe(actor);
        expect(observed).toHaveBeenCalledTimes(2);
        await next.dispose();
        expect(detachments[1]).toHaveBeenCalledTimes(1);
      } finally {
        unregister();
      }
    } finally {
      await ctx.root.fiber.dispose();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('keeps processing turns and resumes feedback when the optional proactive provider is reinstalled', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-turn-feedback-'));
    const ctx = new Context();
    try {
      await mountTurnDependencies(ctx, dataDir, 0);
      await ctx.plugin(turnPlugin);
      const send = vi.fn(async () => {});
      ctx.platform.registerAdapter({
        id: 'onebot', network: 'qq',
        capabilities: { streaming: false, quote: false, forward: false, segmentedReply: false, richSegments: false, actions: [] },
        send,
      });
      const scopeKey = 'qq:group:100' as ScopeKey;
      const store = createProactiveConfigStore(ctx.storage.db);
      store.set(scopeKey, { ...store.defaultConfig, hush: { enabled: true, keywords: ['闭嘴'] } });
      const feedback = createProactiveFeedback({ db: ctx.storage.db });
      feedback.recordDelivery({ impulseId: 'pending', scopeKey, actionTier: 'short_text' });
      const submit = (text: string) => ctx.ingress.submit(groupEvent({ text }));
      const status = () => feedback.list(scopeKey)[0]?.status;
      const install = () => ctx.plugin(proactivePlugin, { enableProactive: false });

      await submit('闭嘴');
      expect(send).toHaveBeenCalledTimes(1);
      expect(status()).toBe('sent');
      expect(store.get(scopeKey).effective.suppressedUntil).toBeUndefined();

      const first = await install();
      expect(ctx.get('feedback')).toBeDefined();
      await first.dispose();
      expect(ctx.get('feedback')).toBeUndefined();
      await submit('闭嘴');
      expect(send).toHaveBeenCalledTimes(2);
      expect(status()).toBe('sent');

      await install();
      await submit('闭嘴');
      expect(send).toHaveBeenCalledTimes(3);
      expect(status()).toBe('hushed');
      expect(store.get(scopeKey).effective.suppressedUntil).toBeGreaterThan(Date.now());
    } finally {
      await ctx.root.fiber.dispose();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
