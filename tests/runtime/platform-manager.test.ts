import { afterEach, describe, expect, it } from 'vitest';
import type { Database } from 'better-sqlite3';
import type {
  AdapterCapabilities,
  DeliveryTarget,
  Endpoint,
  InboundMessage,
  OutboundMessage,
  PlatformAdapter,
  PlatformError,
  PlatformManager,
  PlatformManagerOptions,
  PlatformNotice,
  ScopeKey,
} from '../../src/contracts.ts';
import { createPlatformManager } from '../../src/runtime/platform-manager.ts';
import { forallAsync } from '../helpers/property.ts';
import { openLedgerDb, seedAtom } from '../ledger/ledger-test-utils.ts';

const NOW = Date.UTC(2026, 0, 1, 0, 0, 0);

function makeCaps(overrides: Partial<AdapterCapabilities> = {}): AdapterCapabilities {
  return {
    streaming: true,
    quote: true,
    forward: true,
    segmentedReply: true,
    richSegments: true,
    actions: [],
    ...overrides,
  };
}

interface FakeAdapter extends PlatformAdapter {
  readonly sent: Array<{ target: DeliveryTarget; content: OutboundMessage }>;
  readonly rawCalls: Array<{ action: string; params?: Record<string, unknown> }>;
}

function makeAdapter(options: {
  id: string;
  network?: string;
  selfId?: string;
  capabilities?: Partial<AdapterCapabilities>;
  send?: (target: DeliveryTarget, content: OutboundMessage) => Promise<{ messageId?: string } | void>;
  callRawAction?: (action: string, params?: Record<string, unknown>) => Promise<unknown>;
}): FakeAdapter {
  const sent: FakeAdapter['sent'] = [];
  const rawCalls: FakeAdapter['rawCalls'] = [];
  return {
    id: options.id,
    network: options.network ?? 'qq',
    selfId: options.selfId,
    capabilities: makeCaps(options.capabilities),
    sent,
    rawCalls,
    async send(target, content) {
      sent.push({ target, content });
      if (options.send) return options.send(target, content);
      return { messageId: `${options.id}-msg` };
    },
    async callRawAction(action, params) {
      rawCalls.push({ action, params });
      if (options.callRawAction) return options.callRawAction(action, params);
      return 'ok';
    },
  };
}

function makeManager(
  overrides: Partial<PlatformManagerOptions & { db?: Database; dedupeTtlMs?: number }> = {},
): PlatformManager {
  return createPlatformManager({
    now: () => NOW,
    dedupeLimit: 8,
    actionTimeoutMs: 50,
    resolveHostAddresses: async (host) => (host === 'evil.example' ? ['127.0.0.1'] : ['93.184.216.34']),
    ...overrides,
  });
}

function syncErrorCode(run: () => unknown): string | undefined {
  try {
    run();
  } catch (err) {
    return (err as PlatformError).code;
  }
  return undefined;
}

async function asyncErrorCode(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (err) {
    return (err as PlatformError).code;
  }
  return undefined;
}

const PNG_HEADER = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

describe('ACCESS-01 endpoint 与 scopeKey 双轨寻址', () => {
  let manager: PlatformManager | undefined;
  let db: Database | undefined;

  afterEach(async () => {
    await manager?.close();
    manager = undefined;
    db?.close();
    db = undefined;
  });

  it('ACCESS-01: endpoint 与 scopeKey 解耦，OneBot 与 Milky 共享 qq: 记忆域', () => {
    manager = makeManager();
    manager.registerAdapter(makeAdapter({ id: 'onebot', network: 'qq' }));
    manager.registerAdapter(makeAdapter({ id: 'milky', network: 'qq' }));

    const viaOneBot = manager.scopeKeyFor('onebot', 'onebot:group:123');
    const viaMilky = manager.scopeKeyFor('milky', 'milky:group:123');
    expect(viaOneBot).toBe('qq:group:123');
    expect(viaMilky).toBe('qq:group:123');
    expect(manager.endpointFor('onebot', viaOneBot)).toBe('onebot:group:123');
    expect(manager.endpointFor('milky', viaMilky)).toBe('milky:group:123');
    expect(manager.endpointsFor(viaOneBot)).toEqual(
      expect.arrayContaining(['onebot:group:123', 'milky:group:123']),
    );
  });

  it('ACCESS-01: deliverToSession 兼容 `<adapterId>:<chatType>:<id>` 与会话键，未注册适配器 fail-closed', async () => {
    manager = makeManager();
    const onebot = makeAdapter({ id: 'onebot', network: 'qq' });
    const webchat = makeAdapter({ id: 'webchat', network: 'web' });
    manager.registerAdapter(onebot);
    manager.registerAdapter(webchat);

    // 存量插件把 target.sessionId 存成 `onebot:group:100`（首段是适配器 ID）
    const viaAdapterHead = await manager.deliverToSession('onebot', 'onebot:group:100', 'hi');
    expect(viaAdapterHead.ok).toBe(true);
    expect(viaAdapterHead.scopeKey).toBe('qq:group:100');
    expect(onebot.sent.at(-1)?.target.endpoint).toBe('onebot:group:100');
    expect(onebot.sent.at(-1)?.content).toEqual({ text: 'hi' });

    // 二段会话键 + 三段 scopeKey 都要落到同一 scope
    await manager.deliverToSession('onebot', 'private:200', 'p');
    expect(onebot.sent.at(-1)?.target.scopeKey).toBe('qq:private:200');
    await manager.deliverToSession('webchat', 'web:private:guest', { text: 'w' });
    expect(webchat.sent.at(-1)?.target.scopeKey).toBe('web:private:guest');

    // 跨网络 / 非法 / 未注册一律拒绝，不静默投错端
    await expect(manager.deliverToSession('onebot', 'web:group:1', 'x')).rejects.toMatchObject({
      code: 'SCOPE_INVALID',
    });
    await expect(manager.deliverToSession('onebot', 'garbage', 'x')).rejects.toMatchObject({
      code: 'ENDPOINT_INVALID',
    });
    await expect(manager.deliverToSession('missing', 'group:1', 'x')).rejects.toMatchObject({
      code: 'ADAPTER_UNKNOWN',
    });
  });

  it('ACCESS-01: 群聊/私聊与不同 network 的 scopeKey 互不串域', () => {
    manager = makeManager();
    manager.registerAdapter(makeAdapter({ id: 'onebot', network: 'qq' }));
    manager.registerAdapter(makeAdapter({ id: 'webchat', network: 'web' }));

    const group = manager.scopeKeyFor('onebot', 'onebot:group:100');
    const privateChat = manager.scopeKeyFor('onebot', 'onebot:private:100');
    const web = manager.scopeKeyFor('webchat', 'webchat:group:100');
    expect(new Set([group, privateChat, web]).size).toBe(3);
    expect(group).toBe('qq:group:100');
    expect(privateChat).toBe('qq:private:100');
    expect(web).toBe('web:group:100');
  });

  it('ACCESS-01: 非法 endpoint、未注册适配器与跨网络 scope 明确报错', () => {
    manager = makeManager();
    manager.registerAdapter(makeAdapter({ id: 'onebot', network: 'qq' }));

    for (const endpoint of ['onebot', 'onebot:group', ':group:1', 'onebot:channel:1']) {
      expect(syncErrorCode(() => manager!.scopeKeyFor('onebot', endpoint as Endpoint))).toBe(
        'ENDPOINT_INVALID',
      );
    }
    expect(syncErrorCode(() => manager!.scopeKeyFor('nope', 'nope:group:1'))).toBe('ADAPTER_UNKNOWN');
    expect(syncErrorCode(() => manager!.endpointFor('onebot', 'web:group:1'))).toBe(
      'SCOPE_INVALID',
    );
  });

  it('ACCESS-01: 换协议不丢历史记忆：同 scopeKey 下两适配器读到同一批 atoms', () => {
    manager = makeManager();
    manager.registerAdapter(makeAdapter({ id: 'onebot', network: 'qq' }));
    manager.registerAdapter(makeAdapter({ id: 'milky', network: 'qq' }));

    db = openLedgerDb();
    seedAtom(db, {
      id: 'u-protocol-swap',
      kind: 'utterance',
      scopeKey: manager.scopeKeyFor('onebot', 'onebot:group:123'),
      visibility: 'group_shared',
      content: '换协议前的历史消息',
    });

    const milkyScope = manager.scopeKeyFor('milky', 'milky:group:123');
    const rows = db
      .prepare('SELECT id FROM atoms WHERE scope_key = ? AND visibility = ?')
      .all(milkyScope, 'group_shared') as Array<{ id: string }>;
    expect(rows.map((row) => row.id)).toEqual(['u-protocol-swap']);
  });
});

describe('ACCESS-02 能力协商与自动降级', () => {
  let manager: PlatformManager | undefined;

  afterEach(async () => {
    await manager?.close();
    manager = undefined;
  });

  it('ACCESS-02: 全能力适配器原样投递并返回统一 DeliveryReceipt', async () => {
    manager = makeManager();
    const full = makeAdapter({ id: 'full' });
    manager.registerAdapter(full);

    const receipt = await manager.deliver({
      scopeKey: 'qq:group:123' as ScopeKey,
      content: {
        text: '完整回复',
        quote: true,
        segments: ['第一段', '第二段'],
        images: ['https://cdn.example.com/a.png'],
        forwardNodes: [{ uin: '1', name: 'A', text: '历史' }],
      },
    });

    expect(receipt.ok).toBe(true);
    expect(receipt.adapterId).toBe('full');
    expect(receipt.endpoint).toBe('full:group:123');
    expect(receipt.scopeKey).toBe('qq:group:123');
    expect(receipt.degraded).toEqual([]);
    expect(receipt.latencyMs).toBeGreaterThanOrEqual(0);
    expect(full.sent).toHaveLength(1);
    expect(full.sent[0]?.content.segments).toEqual(['第一段', '第二段']);
    expect(full.sent[0]?.content.quote).toBe(true);
  });

  it('协商原生图片和语音时不放开其他富媒体，也不把本地文件路径当作文字', async () => {
    const hub = makeManager();
    const adapter = makeAdapter({ id: 'partial', capabilities: { richSegments: false, nativeImages: true, nativeRecords: true } });
    hub.registerAdapter(adapter);
    const media = { images: ['/cache/a.png'], records: ['/cache/a.opus'] };
    const scopeKey = 'qq:group:1';
    expect(await hub.deliver({ scopeKey, content: media })).toMatchObject({ ok: true, degraded: [] });
    expect(adapter.sent[0]?.content).toEqual(media);
    const mixed = { ...media, faces: [1], files: [{ file: '/private/path' }], videos: ['/private/movie'] };
    expect(await hub.deliver({ scopeKey, content: mixed })).toMatchObject({ ok: true, degraded: ['richSegments'] });
    expect(adapter.sent[1]?.content).toEqual({ ...media, text: '[视频]\n[文件]\n[表情:1]' });
    await hub.close();
  });

  it('ACCESS-02: 缺 quote/forward/richSegments/segmentedReply/streaming 时自动降级并如实记录', async () => {
    manager = makeManager();
    const limited = makeAdapter({
      id: 'limited',
      capabilities: {
        streaming: false,
        quote: false,
        forward: false,
        segmentedReply: false,
        richSegments: false,
      },
    });
    manager.registerAdapter(limited);

    const receipt = await manager.deliver({
      scopeKey: 'qq:group:123' as ScopeKey,
      content: {
        text: '降级回复',
        quote: true,
        stream: true,
        segments: ['第一段', '第二段'],
        images: ['https://cdn.example.com/a.png'],
        forwardNodes: [{ uin: '1', name: 'A', text: '历史消息' }],
      },
    });

    expect(receipt.ok).toBe(true);
    expect([...receipt.degraded].sort()).toEqual([
      'forward',
      'quote',
      'richSegments',
      'segmentedReply',
      'streaming',
    ]);

    const delivered = limited.sent[0]!.content;
    expect(delivered.quote).toBeFalsy();
    expect(delivered.stream).toBeFalsy();
    expect(delivered.forwardNodes ?? []).toHaveLength(0);
    expect(delivered.images ?? []).toHaveLength(0);
    expect(delivered.segments ?? []).toHaveLength(0);
    expect(delivered.text).toContain('降级回复');
    expect(delivered.text).toContain('第一段');
    expect(delivered.text).toContain('第二段');
    expect(delivered.text).toContain('历史消息');
    expect(delivered.text).toContain('https://cdn.example.com/a.png');
  });

  it('ACCESS-02: callRawAction 严格按 capabilities.actions 白名单放行', async () => {
    manager = makeManager();
    const adapter = makeAdapter({
      id: 'limited',
      capabilities: { actions: ['get_group_info'] },
    });
    manager.registerAdapter(adapter);

    await expect(manager.callRawAction('limited', 'get_group_info', { group_id: '1' })).resolves.toBe(
      'ok',
    );
    expect(adapter.rawCalls).toHaveLength(1);
    expect(await asyncErrorCode(manager.callRawAction('limited', 'set_group_kick'))).toBe(
      'ACTION_UNSUPPORTED',
    );
    expect(adapter.rawCalls).toHaveLength(1);
  });

  it('ACCESS-02: 适配器缺失/投递失败时返回 ok=false 的 DeliveryReceipt 而不是崩溃', async () => {
    manager = makeManager();
    manager.registerAdapter(
      makeAdapter({
        id: 'broken',
        send: async () => {
          throw new Error('socket closed');
        },
      }),
    );
    manager.registerAdapter(makeAdapter({ id: 'web', network: 'web' }));

    const broken = await manager.deliver({
      scopeKey: 'qq:group:1' as ScopeKey,
      adapterId: 'broken',
      content: { text: 'hi' },
    });
    expect(broken.ok).toBe(false);
    expect(broken.error).toContain('socket closed');

    const noAdapter = await manager.deliver({
      scopeKey: 'qq:group:1' as ScopeKey,
      adapterId: 'missing',
      content: { text: 'hi' },
    });
    expect(noAdapter.ok).toBe(false);
    expect(noAdapter.error).toBeTruthy();

    // 网络内完全没有适配器：返回失败回执而不是抛错/静默丢失。
    const webOnly = makeManager();
    webOnly.registerAdapter(makeAdapter({ id: 'web', network: 'web' }));
    const unreachable = await webOnly.deliver({
      scopeKey: 'qq:group:1' as ScopeKey,
      content: { text: 'hi' },
    });
    expect(unreachable.ok).toBe(false);
    expect(unreachable.error).toBeTruthy();
    await webOnly.close();
  });
});

describe('ACCESS-03 入站公共防护', () => {
  let manager: PlatformManager | undefined;

  afterEach(async () => {
    await manager?.close();
    manager = undefined;
  });

  it('ACCESS-03: 同一 adapterId+messageId LRU 幂等去重，淘汰后允许重新接收', async () => {
    manager = makeManager({ dedupeLimit: 2 });
    const adapter = makeAdapter({ id: 'onebot' });
    manager.registerAdapter(adapter);
    const received: InboundMessage[] = [];
    manager.onInbound((message) => {
      received.push(message);
    });

    const ingest = (messageId: string) =>
      manager!.ingest({
        adapterId: 'onebot',
        chatType: 'group',
        targetId: '100',
        messageId,
        senderId: 'u1',
        text: `消息 ${messageId}`,
      });

    expect((await ingest('m1')).accepted).toBe(true);
    expect((await ingest('m2')).accepted).toBe(true);
    expect(await ingest('m1')).toMatchObject({ accepted: false, reason: 'duplicate' });

    // m1 命中刷新 LRU；插入 m3 时淘汰 m2
    expect((await ingest('m3')).accepted).toBe(true);
    expect((await ingest('m2')).accepted).toBe(true);
    expect(await ingest('m3')).toMatchObject({ accepted: false, reason: 'duplicate' });

    expect(received.map((message) => message.messageId)).toEqual(['m1', 'm2', 'm3', 'm2']);
    const first = received[0]!;
    expect(first.scopeKey).toBe('qq:group:100');
    expect(first.endpoint).toBe('onebot:group:100');
    expect(first.senderId).toBe('u1');
  });

  it('ACCESS-03: 防自回环：Bot 自身消息不进入认知链路', async () => {
    manager = makeManager();
    manager.registerAdapter(makeAdapter({ id: 'onebot', selfId: 'bot-1' }));
    const received: InboundMessage[] = [];
    manager.onInbound((message) => {
      received.push(message);
    });

    const self = await manager.ingest({
      adapterId: 'onebot',
      chatType: 'group',
      targetId: '100',
      messageId: 'self-1',
      senderId: 'bot-1',
      text: '我自己说的话',
    });
    expect(self).toMatchObject({ accepted: false, reason: 'self-loop' });
    expect(received).toHaveLength(0);

    const human = await manager.ingest({
      adapterId: 'onebot',
      chatType: 'group',
      targetId: '100',
      messageId: 'human-1',
      senderId: 'u1',
      text: '真人消息',
    });
    expect(human.accepted).toBe(true);
    expect(received).toHaveLength(1);
  });

  it('ACCESS-03: 入站媒体 10MB 上限与 magic bytes 校验', async () => {
    manager = makeManager();
    manager.registerAdapter(makeAdapter({ id: 'onebot' }));

    const oversized = new Uint8Array(10 * 1024 * 1024 + 1);
    oversized.set(PNG_HEADER);
    const oversizedOutcome = await manager.ingest({
        adapterId: 'onebot',
        chatType: 'group',
        targetId: '100',
        messageId: 'big-1',
        senderId: 'u1',
        media: [{ data: oversized, mime: 'image/png', ext: 'png' }],
      });
    expect(oversizedOutcome).toMatchObject({ accepted: true });
    expect(oversizedOutcome.message?.media).toEqual([]);

    const spoofed = new TextEncoder().encode('this is definitely not a png');
    const spoofedOutcome = await manager.ingest({
        adapterId: 'onebot',
        chatType: 'group',
        targetId: '100',
        messageId: 'spoof-1',
        senderId: 'u1',
        media: [{ data: spoofed, mime: 'image/png', ext: 'png' }],
      });
    expect(spoofedOutcome).toMatchObject({ accepted: true });
    expect(spoofedOutcome.message?.media).toEqual([]);

    const validOutcome = await manager.ingest({
        adapterId: 'onebot',
        chatType: 'group',
        targetId: '100',
        messageId: 'ok-1',
        senderId: 'u1',
        media: [{ data: PNG_HEADER, mime: 'image/png', ext: 'png' }],
      });
    expect(validOutcome).toMatchObject({ accepted: true });
    expect(validOutcome.message?.media).toHaveLength(1);
  });

  it('ACCESS-03: 魔数白名单覆盖主流图片与音频格式（JPEG/PNG/GIF/WebP/WAV/MP3/OGG/SILK）', async () => {
    manager = makeManager();
    manager.registerAdapter(makeAdapter({ id: 'onebot' }));

    const bytesOf = (values: readonly number[]): Uint8Array => new Uint8Array(values);
    const riff = (kind: 'WEBP' | 'WAVE'): Uint8Array => {
      const header = new Uint8Array(16);
      header.set(new TextEncoder().encode('RIFF'), 0);
      header.set(new TextEncoder().encode(kind), 8);
      return header;
    };
    const samples: Array<{ name: string; mime: string; ext: string; bytes: Uint8Array }> = [
      { name: 'jpeg', mime: 'image/jpeg', ext: 'jpg', bytes: bytesOf([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]) },
      { name: 'png', mime: 'image/png', ext: 'png', bytes: PNG_HEADER },
      {
        name: 'gif',
        mime: 'image/gif',
        ext: 'gif',
        bytes: bytesOf([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0]),
      },
      { name: 'webp', mime: 'image/webp', ext: 'webp', bytes: riff('WEBP') },
      { name: 'wav', mime: 'audio/wav', ext: 'wav', bytes: riff('WAVE') },
      {
        name: 'mp3',
        mime: 'audio/mpeg',
        ext: 'mp3',
        bytes: bytesOf([0x49, 0x44, 0x33, 0x03, 0, 0]),
      },
      {
        name: 'ogg',
        mime: 'audio/ogg',
        ext: 'ogg',
        bytes: bytesOf([0x4f, 0x67, 0x67, 0x53, 0, 0x02, 0, 0]),
      },
      {
        name: 'silk',
        mime: 'audio/silk',
        ext: 'silk',
        bytes: bytesOf([0x02, ...new TextEncoder().encode('#!SILK_V3')]),
      },
    ];

    for (const sample of samples) {
      const outcome = await manager.ingest({
        adapterId: 'onebot',
        chatType: 'group',
        targetId: '100',
        messageId: `magic-${sample.name}`,
        senderId: 'u1',
        media: [{ data: sample.bytes, mime: sample.mime, ext: sample.ext }],
      });
      expect(outcome, `${sample.name} 应通过魔数校验`).toMatchObject({ accepted: true });
    }

    // 声明类型与真实字节不一致时必须拒绝，而不是信适配器。
    const mismatch = await manager.ingest({
      adapterId: 'onebot',
      chatType: 'group',
      targetId: '100',
      messageId: 'magic-mismatch',
      senderId: 'u1',
      media: [{ data: PNG_HEADER, mime: 'audio/ogg', ext: 'ogg' }],
    });
    expect(mismatch).toMatchObject({ accepted: true });
    expect(mismatch.message?.media).toEqual([]);
  });

  it('P3.4: 坏附件逐项过滤，合法附件保留；通用文件 ≤20MB 可通过', async () => {
    manager = makeManager();
    manager.registerAdapter(makeAdapter({ id: 'onebot' }));
    const textFile = new TextEncoder().encode('hello 文件');
    const outcome = await manager.ingest({
      adapterId: 'onebot',
      chatType: 'group',
      targetId: '100',
      messageId: 'mixed-files',
      senderId: 'u1',
      media: [
        { data: new TextEncoder().encode('not-png'), mime: 'image/png', ext: 'png' },
        { data: textFile, mime: 'text/plain', ext: 'txt' },
      ],
    });
    expect(outcome.accepted).toBe(true);
    expect(outcome.message?.media).toHaveLength(1);
    expect(outcome.message?.media[0]?.ext).toBe('txt');

    const tooLarge = new Uint8Array(20 * 1024 * 1024 + 1);
    tooLarge.set(new TextEncoder().encode('hello'));
    const oversized = await manager.ingest({
      adapterId: 'onebot',
      chatType: 'group',
      targetId: '100',
      messageId: 'file-too-large',
      senderId: 'u1',
      media: [{ data: tooLarge, mime: 'application/octet-stream', ext: 'bin' }],
    });
    expect(oversized.accepted).toBe(true);
    expect(oversized.message?.media).toEqual([]);
  });

  it('deduplicates concurrent copies while validating remote attachments', async () => {
    const dns = Promise.withResolvers<string[]>();
    const received: InboundMessage[] = [];
    manager = makeManager({
      resolveHostAddresses: () => dns.promise,
      onInbound: (message) => { received.push(message); },
    });
    manager.registerAdapter(makeAdapter({ id: 'onebot' }));
    const input = {
      adapterId: 'onebot',
      chatType: 'group' as const,
      targetId: '123',
      senderId: '5',
      messageId: 'duplicate-media',
      media: [{ url: 'https://cdn.example.com/photo.png' }],
    };
    const first = manager.ingest(input);
    const duplicate = manager.ingest(input);
    dns.resolve(['93.184.216.34']);
    expect(await first).toMatchObject({ accepted: true });
    expect(await duplicate).toEqual({ accepted: false, reason: 'duplicate' });
    expect(received).toHaveLength(1);
  });

  it('accepts one copy per adapter and chat when message IDs overlap during attachment validation', async () => {
    await forallAsync('concurrent inbound dedupe per chat', (rng) => ({
      messageId: rng.string('0123456789', 1, 10),
      targetId: String(rng.int(1, 1000)),
      copies: Array.from({ length: 4 }, () => rng.int(2, 6)),
      order: Array.from({ length: 4 }, () => rng.nextU32()),
    }), async ({ messageId, targetId, copies, order }) => {
      const dns = Promise.withResolvers<string[]>();
      const received: InboundMessage[] = [];
      const active = makeManager({
        resolveHostAddresses: () => dns.promise,
        onInbound: (message) => { received.push(message); },
      });
      try {
        active.registerAdapter(makeAdapter({ id: 'onebot' }));
        active.registerAdapter(makeAdapter({ id: 'alternate' }));
        const scopes = [
          { adapterId: 'onebot', chatType: 'group', targetId },
          { adapterId: 'onebot', chatType: 'group', targetId: `${targetId}0` },
          { adapterId: 'onebot', chatType: 'private', targetId },
          { adapterId: 'alternate', chatType: 'group', targetId },
        ] as const;
        const inputs = scopes.map((scope) => ({
          ...scope, messageId, senderId: '5000', media: [{ url: 'https://cdn.example.com/photo.png' }],
        }));
        const pending = inputs.map(() => [] as ReturnType<PlatformManager['ingest']>[]);
        const sequence = order.map((_, index) => index).sort((a, b) => order[a]! - order[b]!);
        for (let round = 0; round < Math.max(...copies); round += 1) {
          for (const index of sequence) {
            if (round < copies[index]!) pending[index]!.push(active.ingest(inputs[index]!));
          }
        }
        dns.resolve(['93.184.216.34']);
        for (const group of pending) {
          const [first, ...duplicates] = await Promise.all(group);
          expect(first).toMatchObject({ accepted: true });
          expect(duplicates).toEqual(duplicates.map(() => ({ accepted: false, reason: 'duplicate' })));
        }
        for (const input of inputs) {
          expect(await active.ingest(input)).toEqual({ accepted: false, reason: 'duplicate' });
        }
        expect(received.map((message) => message.endpoint).sort()).toEqual(
          scopes.map((scope) => `${scope.adapterId}:${scope.chatType}:${scope.targetId}`).sort(),
        );
      } finally {
        dns.resolve(['93.184.216.34']);
        await active.close();
      }
    }, { runs: 32 });
  });

  it('P3.4: inbound_dedupe 跨 manager 重启恢复 7 天去重', async () => {
    const localDb = openLedgerDb();
    try {
      const first = makeManager({ db: localDb });
      first.registerAdapter(makeAdapter({ id: 'onebot' }));
      expect(
        await first.ingest({
          adapterId: 'onebot',
          chatType: 'group',
          targetId: '100',
          messageId: 'persisted-1',
          senderId: 'u1',
          text: '只处理一次',
        }),
      ).toMatchObject({ accepted: true });
      await first.close();

      const second = makeManager({ db: localDb });
      second.registerAdapter(makeAdapter({ id: 'onebot' }));
      expect(
        await second.ingest({
          adapterId: 'onebot',
          chatType: 'group',
          targetId: '100',
          messageId: 'persisted-1',
          senderId: 'u1',
          text: '只处理一次',
        }),
      ).toMatchObject({ accepted: false, reason: 'duplicate' });
      await second.close();
    } finally {
      localDb.close();
    }
  });

  it('ACCESS-03: 防 SSRF：file://、私网/回环/元数据地址与解析到内网的域名全部拒绝', async () => {
    manager = makeManager();
    manager.registerAdapter(makeAdapter({ id: 'onebot' }));

    const ingestUrl = (messageId: string, url: string) =>
      manager!.ingest({
        adapterId: 'onebot',
        chatType: 'group',
        targetId: '100',
        messageId,
        senderId: 'u1',
        media: [{ url }],
      });

    for (const url of [
      'file:///etc/passwd',
      'ftp://cdn.example.com/a.png',
      'http://127.0.0.1/secret.png',
      'http://10.0.0.5/a.png',
      'http://169.254.169.254/latest/meta-data',
      'http://[::1]/a.png',
      'https://evil.example/a.png',
    ]) {
      const outcome = await ingestUrl(`ssrf-${url.length}-${url.replace(/\W/g, '')}`, url);
      expect(outcome).toMatchObject({ accepted: true });
      expect(outcome.message?.media).toEqual([]);
    }

    expect(
      await ingestUrl('public', 'https://cdn.example.com/a.png'),
    ).toMatchObject({ accepted: true });
  });

  it('ACCESS-03: notice 归一化为标准 scopeKey/actorId，未知类型降级为 unknown', async () => {
    manager = makeManager();
    manager.registerAdapter(makeAdapter({ id: 'onebot', network: 'qq' }));
    const notices: PlatformNotice[] = [];
    manager.onNotice((notice) => {
      notices.push(notice);
    });

    const raw = {
      post_type: 'notice',
      notice_type: 'group_decrease',
      group_id: 123,
      user_id: 456,
      operator_id: 789,
    };
    const notice = manager.ingestNotice({ adapterId: 'onebot', raw });
    expect(notice.kind).toBe('group_decrease');
    expect(notice.rawKind).toBe('group_decrease');
    expect(notice.scopeKey).toBe('qq:group:123');
    expect(notice.groupId).toBe('123');
    expect(notice.actorId).toBe('456');
    expect(notice.raw).toBe(raw);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.kind).toBe('group_decrease');

    const unknown = manager.ingestNotice({
      adapterId: 'onebot',
      raw: { post_type: 'notice', notice_type: 'weird_thing', group_id: 1, user_id: 2 },
    });
    expect(unknown.kind).toBe('unknown');
    expect(unknown.rawKind).toBe('weird_thing');
    expect(unknown.raw).toEqual({ post_type: 'notice', notice_type: 'weird_thing', group_id: 1, user_id: 2 });
  });

  it('ACCESS-03: callRawAction 超时与适配器断连清理在途请求', async () => {
    manager = makeManager({ actionTimeoutMs: 30 });
    manager.registerAdapter(
      makeAdapter({
        id: 'slow',
        capabilities: { actions: ['slow_op'] },
        callRawAction: () => new Promise(() => {}),
      }),
    );

    expect(
      await asyncErrorCode(manager.callRawAction('slow', 'slow_op', {}, { timeoutMs: 20 })),
    ).toBe('ACTION_TIMEOUT');

    const pending = manager
      .callRawAction('slow', 'slow_op', {}, { timeoutMs: 5000 })
      .catch((err: PlatformError) => err);
    await manager.removeAdapter('slow');
    const failure = await pending;
    expect((failure as PlatformError).code).toBe('ADAPTER_DISCONNECTED');
  });
});
