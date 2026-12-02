import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Context,
  type DeliveryReceipt,
  type DeliveryRequest,
  type Endpoint,
  type OutboundMessage,
  type PlatformAdapter,
  type ScopeKey,
} from '../../src/contracts.ts';
import { createEffectDispatcher } from '../../src/engine/effects.ts';
import { createPlatformManager } from '../../src/runtime/platform-manager.ts';
import { createPrivacyWall } from '../../src/ledger/privacy.ts';
import * as onebot from '../../src/plugins/adapter-onebot/index.ts';
import * as webchat from '../../plugins/ext-webchat/index.ts';
import { openLedgerDb, seedAtom } from '../ledger/ledger-test-utils.ts';

const QQ_SCOPE = 'qq:group:100' as ScopeKey;
const WEB_SCOPE = 'web:group:g1' as ScopeKey;

function fakePipeline() {
  return {
    registerAdapter: vi.fn(() => () => {}),
    registerTool: vi.fn(() => () => {}),
    dispatch: vi.fn(async () => {}),
    sendMessage: vi.fn(async () => {}),
    invokeTool: vi.fn(async () => ''),
    callAdapterAction: vi.fn(async () => ({})),
    listTools: () => [],
  };
}

function fakeWebui() {
  const routes = new Map<string, (req: any, res?: any) => unknown>();
  return {
    routes,
    registerPage: vi.fn(() => () => {}),
    registerRoute: vi.fn((_plugin: string, method: string, sub: string, handler: (req: any, res?: any) => unknown) => {
      routes.set(`${method.toUpperCase()} ${sub}`, handler);
      return () => routes.delete(`${method.toUpperCase()} ${sub}`);
    }),
  };
}

function fakeSseRes() {
  const state = {
    status: 0,
    frames: [] as string[],
    writableEnded: false,
    destroyed: false,
    writeHead(status: number) { state.status = status; },
    write(chunk: string) { state.frames.push(String(chunk)); },
    end() { state.writableEnded = true; },
    once() {},
  };
  return state;
}

function openSse(handler: (req: any, res?: any) => unknown, sid: string) {
  const res = fakeSseRes();
  let close: (() => void) | undefined;
  const req = {
    params: { sessionId: sid },
    destroyed: false,
    on(event: string, fn: () => void) { if (event === 'close') close = fn; },
  };
  const pending = Promise.resolve(handler(req, res));
  return { res, pending, close: () => close?.() };
}

describe('PLUGIN-01 v2 平台适配器', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function setupOneBot() {
    const ctx = new Context();
    const registered: PlatformAdapter[] = [];
    const platform = {
      registerAdapter: vi.fn((adapter: PlatformAdapter) => {
        registered.push(adapter);
        return () => {
          const index = registered.indexOf(adapter);
          if (index >= 0) registered.splice(index, 1);
        };
      }),
      listAdapters: () => registered.map((adapter) => ({ id: adapter.id, network: adapter.network, capabilities: adapter.capabilities })),
    };
    ctx.provide('pipeline', fakePipeline() as never);
    ctx.provide('platform', platform as never);
    await ctx.plugin({ name: onebot.name, inject: onebot.inject, apply: onebot.apply }, {
      mode: 'disabled',
    });
    cleanups.push(() => ctx.root.fiber.dispose());
    return { ctx, platform, registered };
  }

  it('PLUGIN-01: adapter-onebot 注册 network=qq 的 v2 PlatformAdapter 且保留三模式', async () => {
    const { registered } = await setupOneBot();
    expect(registered).toHaveLength(1);
    const adapter = registered[0]!;
    expect(adapter.id).toBe('onebot');
    expect(adapter.network).toBe('qq');
    expect(adapter.capabilities.forward).toBe(true);
    expect(adapter.capabilities.actions).toEqual(expect.arrayContaining(['send_group_msg', 'get_login_info']));
    const modeField = onebot.schema.fields.mode as { options?: string[] };
    expect(modeField.options).toEqual(['disabled', 'forward', 'reverse']);
  });

  it('PLUGIN-01: ext-webchat 注册 network=web、streaming=true 且 sendStream 推送增量', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-m4-webchat-'));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const ctx = new Context();
    const manager = createPlatformManager();
    const webui = fakeWebui();
    ctx.provide('platform', manager as never);
    ctx.provide('pipeline', fakePipeline() as never);
    ctx.provide('webui', webui as never);
    await ctx.plugin({
      name: webchat.name,
      inject: webchat.inject.required,
      apply: webchat.apply,
    }, { __dataDir: dataDir });
    cleanups.push(() => ctx.root.fiber.dispose());
    cleanups.push(() => manager.close());

    const info = manager.listAdapters().find((adapter) => adapter.id === 'webchat');
    expect(info).toBeTruthy();
    expect(info?.network).toBe('web');
    expect(info?.capabilities.streaming).toBe(true);

    const exported = (webchat as unknown as {
      createWebChatPlatformAdapter?: (options: {
        persistReply: (sessionId: string, payload: { text: string }) => Record<string, unknown>;
        publish: (sessionId: string, message: Record<string, unknown>) => void;
        publishDelta?: (sessionId: string, text: string) => void;
      }) => PlatformAdapter;
    }).createWebChatPlatformAdapter;
    expect(typeof exported).toBe('function');
    const persistReply = vi.fn((sessionId: string, payload: { text: string }) => ({
      role: 'assistant',
      atomId: `atom-${sessionId}`,
      text: payload.text,
      ts: new Date().toISOString(),
    }));
    const publish = vi.fn((_sessionId: string, _message: Record<string, unknown>) => {});
    const deltas: string[] = [];
    const factoryAdapter = exported!({
      persistReply,
      publish,
      publishDelta: (_sessionId, text) => deltas.push(text),
    });
    expect(factoryAdapter.network).toBe('web');
    expect(factoryAdapter.capabilities.streaming).toBe(true);

    const sendStream = (factoryAdapter as unknown as {
      sendStream?: (target: unknown, chunks: AsyncIterable<string>) => Promise<unknown>;
    }).sendStream;
    expect(typeof sendStream).toBe('function');
    const target = {
      adapterId: 'webchat',
      endpoint: 'webchat:group:g1' as Endpoint,
      scopeKey: WEB_SCOPE,
      chatType: 'group' as const,
      targetId: 'g1',
    };
    async function* chunks(): AsyncGenerator<string> {
      yield '第一段';
      yield '第二段';
    }
    await sendStream!(target, chunks());
    expect(deltas).toEqual(['第一段', '第二段']);
    expect(persistReply).toHaveBeenLastCalledWith('group:g1', expect.objectContaining({ text: '第一段第二段' }));
    expect(publish).toHaveBeenLastCalledWith('group:g1', expect.objectContaining({ text: '第一段第二段' }));

    // 用工厂适配器接管 webchat，验证 EffectDispatcher 的主动/定时消息可送达。
    await manager.removeAdapter('webchat');
    manager.registerAdapter(factoryAdapter);
    const db = openLedgerDb();
    cleanups.push(() => {
      db.close();
    });
    const dispatcher = createEffectDispatcher({ db, platform: manager });
    const delivery = await dispatcher.dispatch([{
      type: 'reply.send',
      scopeKey: WEB_SCOPE,
      content: { text: '主动问候' },
    }]);
    expect(delivery[0]?.ok).toBe(true);
    expect(publish).toHaveBeenLastCalledWith('group:g1', expect.objectContaining({ text: '主动问候' }));
  });

  it('PLUGIN-01: OneBot ↔ Milky 热切换后同一 qq scope 的 atoms/别名/投递零迁移', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-m4-onebot-'));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const ctx = new Context();
    const manager = createPlatformManager();
    ctx.provide('platform', manager as never);
    ctx.provide('pipeline', fakePipeline() as never);
    await ctx.plugin({ name: onebot.name, inject: onebot.inject, apply: onebot.apply }, {
      mode: 'disabled',
    });
    cleanups.push(() => ctx.root.fiber.dispose());
    expect(manager.listAdapters().some((adapter) => adapter.id === 'onebot' && adapter.network === 'qq')).toBe(true);

    const db = openLedgerDb();
    cleanups.push(() => {
      db.close();
    });
    seedAtom(db, { id: 'memory-1', scopeKey: QQ_SCOPE, content: '切换前记忆' });
    createPrivacyWall(db).grantMembership({ uid: 'u1', scopeKey: QQ_SCOPE, alias: '小明' });
    const before = {
      atoms: (db.prepare('SELECT COUNT(*) AS c FROM atoms').get() as { c: number }).c,
      aliases: (db.prepare('SELECT COUNT(*) AS c FROM member_aliases').get() as { c: number }).c,
    };

    await manager.removeAdapter('onebot');
    const send = vi.fn(async (_target: unknown, _content: OutboundMessage): Promise<void> => {});
    const milky: PlatformAdapter = {
      id: 'milky',
      network: 'qq',
      capabilities: {
        streaming: false,
        quote: true,
        forward: true,
        segmentedReply: true,
        richSegments: true,
        actions: ['send_group_msg'],
      },
      send,
    };
    manager.registerAdapter(milky);
    cleanups.push(() => manager.close());

    const receipt: DeliveryReceipt = await manager.deliver({
      scopeKey: QQ_SCOPE,
      content: { text: '切换后投递' },
    });
    expect(receipt.ok).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(manager.scopeKeyFor('milky', 'milky:group:100' as Endpoint)).toBe(QQ_SCOPE);
    expect((db.prepare('SELECT COUNT(*) AS c FROM atoms').get() as { c: number }).c).toBe(before.atoms);
    expect((db.prepare('SELECT COUNT(*) AS c FROM member_aliases').get() as { c: number }).c).toBe(before.aliases);
  });
});
