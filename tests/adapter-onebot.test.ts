import http from 'node:http';
import net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import {
  Context,
  Service,
  type ChatRequest,
  type ChatResult,
  type EmbedRequest,
  type EmbedResult,
  type JudgeRequest,
  type LlmService,
  type PlatformNoticeEvent,
  type ReplyContent,
  type UnifiedMessageEvent,
} from '../src/contracts.ts';
import * as onebotPlugin from '../src/plugins/adapter-onebot/index.ts';
import {
  buildOneBotSendRequest,
  normalizeOneBotMessage,
  normalizeOneBotNotice,
  parseSegments,
  resolveForwardFromRaw,
  resolveReplyFromRaw,
  type OneBotRawMessage,
} from '../src/plugins/adapter-onebot/normalize.ts';
import { OneBotWsTransport, reverseListenRetryDelay } from '../src/plugins/adapter-onebot/transport.ts';
import * as pipelinePlugin from '../src/engine/pipeline.ts';
import { expandMessageReferences } from '../src/engine/reference-context.ts';
import { createPlatformManager } from '../src/runtime/platform-manager.ts';
import { createFakeLlm, createLiveHarness, groupEvent } from './engine/live-harness.ts';

class EchoLlmService extends Service implements LlmService {
  constructor(ctx: Context) {
    super(ctx, 'llm');
  }

  async chat(req: ChatRequest): Promise<ChatResult> {
    const last = req.messages[req.messages.length - 1];
    const body = typeof last.content === 'string' ? last.content : 'multimodal';
    return { text: `echo:${body}` };
  }

  resolveModelInfo(_task: ChatRequest['task'], model?: string) {
    return {
      uid: model ?? 'fake/chat',
      contextWindow: 128_000,
      maxTokens: 2048,
      capabilities: { vision: false, tools: true, jsonMode: false, reasoning: false, embedding: false },
    };
  }

  async judge(_req: JudgeRequest) {
    return {};
  }

  async embed(_req: EmbedRequest): Promise<EmbedResult> {
    throw new Error('not implemented');
  }

  async transcribe(): Promise<never> { throw new Error('ASR not configured'); }
  embedProfile() {
    return undefined;
  }
}

describe('adapter-onebot normalization & reverse WS bridge', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  it('records reply/forward IDs without any network fetch and keeps local reply-to-bot detection', async () => {
    const raw: OneBotRawMessage = {
      post_type: 'message',
      message_type: 'group',
      self_id: 'bot_999',
      group_id: 123456,
      user_id: 777,
      message_id: 'm0',
      sender: { card: 'TesterCard', nickname: 'TesterNick', role: 'admin' },
      message: [
        { type: 'reply', data: { id: 'm1' } },
        { type: 'forward', data: { id: 'fwd-1' } },
        { type: 'at', data: { qq: 'bot_999' } },
        { type: 'text', data: { text: ' look at this ' } },
        { type: 'image', data: { url: 'https://img/root.png' } },
      ],
    };

    const ev = await normalizeOneBotMessage({
      raw,
      selfId: 'bot_999',
      // 纯本地缓存命中：归一化不得依赖 get_msg。
      isBotMessageId: (id) => id === 'm1',
      getGroupName: async () => 'TestGroup',
      replyFn: async () => {},
    });

    expect(ev.platform).toBe('onebot');
    expect(ev.chatType).toBe('group');
    expect(ev.sessionId).toBe('group:123456');
    expect(ev.groupName).toBe('TestGroup');
    expect(ev.senderName).toBe('TesterCard');
    expect(ev.senderRole).toBe('admin');
    expect(ev.isAtBot).toBe(true);
    expect(ev.isReplyToBot).toBe(true);
    expect(ev.replyToId).toBe('m1');
    expect(ev.forwardIds).toEqual(['fwd-1']);
    expect(ev.quoted).toEqual({ messageId: 'm1' });
    expect(ev.text).toBe('look at this [合并转发:fwd-1]');
    expect(ev.segments?.length).toBe(5);
    expect(ev.raw).toBe(raw);
    expect(ev.images).toEqual([{ url: 'https://img/root.png' }]);
  });

  it('keeps reply-to-bot false when the reply ID is not a locally known bot message', async () => {
    const ev = await normalizeOneBotMessage({
      raw: {
        post_type: 'message', message_type: 'group', group_id: 1, user_id: 2, message_id: 'm2',
        message: [{ type: 'reply', data: { id: 'other-msg' } }, { type: 'text', data: { text: '普通回复' } }],
      },
      selfId: 'bot_999',
      isBotMessageId: () => false,
      replyFn: async () => {},
    });
    expect(ev.replyToId).toBe('other-msg');
    expect(ev.isReplyToBot).toBe(false);
    expect(ev.quoted?.text).toBeUndefined();
  });

  it('renders inbound face/record/file/json/share segments into readable text', async () => {
    const ev = await normalizeOneBotMessage({
      raw: {
        post_type: 'message', message_type: 'group', group_id: 777, user_id: 888,
        message_id: 99, sender: { user_id: 888, nickname: '富消息发送者' },
        message: [
          { type: 'text', data: { text: '看看' } },
          { type: 'face', data: { id: '14' } },
          { type: 'record', data: { file: 'https://example.com/a.amr' } },
          { type: 'file', data: { name: '报表.csv', file: 'https://example.com/r.csv' } },
          { type: 'json', data: { data: '{"app":"x"}' } },
          { type: 'share', data: { url: 'https://example.com', title: '示例' } },
        ],
      },
      replyFn: async () => {},
    });
    expect(ev.text).toBe('看看 [表情:14] [语音] [文件:报表.csv] [卡片] [分享:示例]');
  });

  it('MEDIA-02: image 段透传 QQ 表情包线索（sub_type=1 / summary 含表情），普通图保持 image', async () => {
    const ev = await normalizeOneBotMessage({
      raw: {
        post_type: 'message', message_type: 'group', group_id: 777, user_id: 888, message_id: 97,
        sender: { user_id: 888, nickname: '表情发送者' },
        message: [
          { type: 'image', data: { file: 'https://example.com/a.image', sub_type: '1' } },
          { type: 'image', data: { file: 'https://example.com/b.image', summary: '[动画表情]' } },
          { type: 'image', data: { file: 'https://example.com/c.image', sub_type: '0' } },
        ],
      },
      replyFn: async () => {},
    });
    expect(ev.images).toHaveLength(3);
    expect(ev.images?.[0]).toMatchObject({ isAnimatedMeme: true, sourceKind: 'qq_meme' });
    expect(ev.images?.[1]).toMatchObject({ isAnimatedMeme: true, summary: '[动画表情]', sourceKind: 'qq_meme' });
    // 普通图片不得被误判为表情包（缺省即普通 image，不写 sourceKind）。
    expect(ev.images?.[2]?.isAnimatedMeme).toBeUndefined();
    expect(ev.images?.[2]?.sourceKind).toBeUndefined();
  });

  it('MEDIA-02: mface 商城表情既保留文本占位，也把 http(s) 图片纳入入站候选', async () => {
    const ev = await normalizeOneBotMessage({
      raw: {
        post_type: 'message', message_type: 'group', group_id: 777, user_id: 888, message_id: 96,
        sender: { user_id: 888, nickname: '商城表情发送者' },
        message: [
          {
            type: 'mface',
            data: { summary: '猫猫点赞', url: 'https://example.com/mface.png', emoji_id: 'e1' },
          },
        ],
      },
      replyFn: async () => {},
    });
    expect(ev.text).toContain('[表情:猫猫点赞]');
    expect(ev.images).toHaveLength(1);
    expect(ev.images?.[0]).toMatchObject({
      url: 'https://example.com/mface.png',
      isAnimatedMeme: true,
      summary: '猫猫点赞',
      sourceKind: 'qq_mface',
    });
  });

  it('normalizes record segments into audios and asks get_record for mp3 when SILK/AMR', async () => {
    const direct = await normalizeOneBotMessage({
      raw: {
        post_type: 'message', message_type: 'group', group_id: 777, user_id: 888, message_id: 98,
        sender: { user_id: 888, nickname: '语音发送者' },
        message: [{ type: 'record', data: { file: 'https://example.com/a.mp3' } }],
      },
      replyFn: async () => {},
    });
    expect(direct.audios).toEqual([{ url: 'https://example.com/a.mp3', ext: 'mp3' }]);

    const requested: string[] = [];
    const converted = await normalizeOneBotMessage({
      raw: {
        post_type: 'message', message_type: 'group', group_id: 777, user_id: 888, message_id: 97,
        sender: { user_id: 888, nickname: '语音发送者' },
        message: [{ type: 'record', data: { file: 'https://example.com/a.silk' } }],
      },
      getRecord: async (file) => {
        requested.push(file);
        return { file: 'https://cdn.example.com/a.mp3' };
      },
      replyFn: async () => {},
    });
    expect(requested).toEqual([]);
    expect(converted.audios?.[0]).toMatchObject({ url: 'https://example.com/a.silk', ext: 'silk' });
    expect(await converted.audios?.[0]?.resolve?.(new AbortController().signal))
      .toEqual({ url: 'https://cdn.example.com/a.mp3', ext: 'mp3' });
    expect(requested).toEqual(['https://example.com/a.silk']);

    const fallback = await normalizeOneBotMessage({
      raw: {
        post_type: 'message', message_type: 'group', group_id: 777, user_id: 888, message_id: 96,
        sender: { user_id: 888, nickname: '语音发送者' },
        message: [{ type: 'record', data: { file: 'https://example.com/a.amr' } }],
      },
      getRecord: async () => { throw new Error('get_record unsupported'); },
      replyFn: async () => {},
    });
    expect(fallback.audios?.[0]).toMatchObject({ url: 'https://example.com/a.amr', ext: 'amr' });
    expect(await fallback.audios?.[0]?.resolve?.(new AbortController().signal)).toBeUndefined();
  });

  it('decodes inline base64 audio returned by get_record without touching local paths', async () => {
    const inline = await normalizeOneBotMessage({
      raw: {
        post_type: 'message', message_type: 'private', user_id: 888, message_id: 95,
        sender: { user_id: 888, nickname: '语音发送者' },
        message: [{ type: 'record', data: { file: '/napcat/voice/1.silk' } }],
      },
      getRecord: async () => ({ base64: Buffer.from('ID3fake-mp3').toString('base64') }),
      replyFn: async () => {},
    });
    expect(inline.audios).toHaveLength(1);
    const audio = await inline.audios?.[0]?.resolve?.(new AbortController().signal);
    expect(audio?.data).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(audio!.data!).toString('utf8')).toBe('ID3fake-mp3');

    const localOnly = await normalizeOneBotMessage({
      raw: {
        post_type: 'message', message_type: 'private', user_id: 888, message_id: 94,
        sender: { user_id: 888, nickname: '语音发送者' },
        message: [{ type: 'record', data: { file: '/napcat/voice/2.silk' } }],
      },
      getRecord: async () => ({ file: '/napcat/voice/2.mp3' }),
      replyFn: async () => {},
    });
    expect(await localOnly.audios?.[0]?.resolve?.(new AbortController().signal)).toBeUndefined();
  });

  it('defers get_record on observed turns and transcribes after wake', async () => {
    const getRecord = vi.fn(async () => ({ base64: Buffer.from('ID3fake-mp3').toString('base64') }));
    const llm = createFakeLlm({ transcriptReply: '测试语音已转写' });
    const harness = await createLiveHarness({ llm });
    try {
      for (const [messageId, isAtBot] of [[501, false], [502, true]] as const) {
        const normalized = await normalizeOneBotMessage({
          raw: {
            post_type: 'message', message_type: 'group', group_id: 100, user_id: 888, message_id: messageId,
            sender: { user_id: 888, nickname: '语音发送者' },
            message: [{ type: 'record', data: { file: 'voice-1.silk' } }],
          },
          getRecord,
          replyFn: async () => {},
        });
        await harness.send(groupEvent({ messageId: String(messageId), text: normalized.text, audios: normalized.audios, isAtBot }));
        expect(getRecord).toHaveBeenCalledTimes(isAtBot ? 1 : 0);
      }
      expect(llm.transcribeCalls).toHaveLength(1);
    } finally {
      await harness.close();
    }
  });

  it('renders inbound forward/node segments as readable placeholders (text never empty)', async () => {
    // 旧实现只处理 face/record/file/json/share：纯合并转发消息的 event.text 为空，模型看不到内容。
    const withId = await normalizeOneBotMessage({
      raw: {
        post_type: 'message', message_type: 'group', group_id: 777, user_id: 888, message_id: 100,
        sender: { user_id: 888, nickname: '转发者' },
        message: [{ type: 'forward', data: { id: 'fwd-abc' } }],
      },
      replyFn: async () => {},
    });
    expect(withId.text).toBe('[合并转发:fwd-abc]');

    const withResId = await normalizeOneBotMessage({
      raw: {
        post_type: 'message', message_type: 'group', group_id: 777, user_id: 888, message_id: 101,
        message: [{ type: 'forward', data: { res_id: 'res-xyz' } }],
      },
      replyFn: async () => {},
    });
    expect(withResId.text).toBe('[合并转发:res-xyz]');

    // 部分协议端把转发内容（节点数组）直接塞在 forward.data.content 里：带上节点数。
    const withContent = await normalizeOneBotMessage({
      raw: {
        post_type: 'message', message_type: 'group', group_id: 777, user_id: 888, message_id: 102,
        message: [{ type: 'text', data: { text: '看这个' } }, { type: 'forward', data: { content: [{}, {}] } }],
      },
      replyFn: async () => {},
    });
    expect(withContent.text).toBe('看这个 [合并转发:2个节点]');

    // node 段（展开的转发节点）同样要占位，且能体现节点数。
    const withNodes = await normalizeOneBotMessage({
      raw: {
        post_type: 'message', message_type: 'group', group_id: 777, user_id: 888, message_id: 103,
        message: [
          { type: 'node', data: { content: [{ type: 'text', data: { text: '节点一' } }] } },
          { type: 'node', data: { content: [{ type: 'text', data: { text: '节点二' } }] } },
        ],
      },
      replyFn: async () => {},
    });
    expect(withNodes.text).not.toBe('');
    expect(withNodes.text).toContain('[合并转发:2个节点]');

    // 引用正文不再在归一化阶段展开：只保留 replyToId，等门控后按需解析。
    const quoted = await normalizeOneBotMessage({
      raw: {
        post_type: 'message', message_type: 'group', group_id: 777, user_id: 888, message_id: 104,
        message: [{ type: 'reply', data: { id: 'm-forward' } }, { type: 'text', data: { text: '同意' } }],
      },
      replyFn: async () => {},
    });
    expect(quoted.replyToId).toBe('m-forward');
    expect(quoted.quoted).toEqual({ messageId: 'm-forward' });
    expect(quoted.quoted?.text).toBeUndefined();
  });

  it('normalizes OneBot notice/request frames into PlatformNoticeEvent', () => {
    const poke = normalizeOneBotNotice({
      post_type: 'notice',
      notice_type: 'notify',
      sub_type: 'poke',
      group_id: 888,
      user_id: 111,
      target_id: 222,
    });
    expect(poke).toMatchObject({
      platform: 'onebot',
      kind: 'poke',
      sessionId: 'group:888',
      groupId: '888',
      userId: '111',
      targetId: '222',
    });

    const friendReq = normalizeOneBotNotice({
      post_type: 'request',
      request_type: 'friend',
      user_id: 333,
    });
    expect(friendReq).toMatchObject({
      platform: 'onebot',
      kind: 'friend_request',
      sessionId: 'private:333',
      userId: '333',
    });
  });

  it('runs end-to-end reverse WS flow: Bearer auth, version probe, message reply, callAdapterAction, notice', async () => {
    const ctx = new Context();
    await ctx.plugin(pipelinePlugin, {});
    ctx.provide('platform', createPlatformManager());
    // 适配器单测替身：v2 入站主链由 ingress 承担；这里只验证适配器归一化 + 出站回包。
    const actionsSeen: string[] = [];
    ctx.provide('ingress', {
      async submit(ev: UnifiedMessageEvent) {
        ctx.emit('bot/message-observe', ev);
        if (ev.isAtBot) await ev.reply(`echo:${ev.text}`);
      },
      async deliver() {},
    });
    new EchoLlmService(ctx);

    let boundPort = 0;
    const listeningReady = new Promise<void>((resolve) => {
      void ctx.plugin(onebotPlugin, {
        mode: 'reverse',
        reverseHost: '127.0.0.1',
        reversePort: 0,
        reversePath: '/onebot/v11/ws',
        accessToken: 'secret-tok',
        actionTimeoutMs: 3000,
        replyWithQuote: true,
        onReverseListening: (port) => {
          boundPort = port;
          resolve();
        },
      });
    });
    cleanups.push(() => ctx.root.fiber.dispose());
    await listeningReady;
    expect(boundPort).toBeGreaterThan(0);

    const disconnected = await ctx.platform.deliver({
      adapterId: 'onebot', scopeKey: 'qq:group:123456', content: { text: 'before connection' },
    });
    expect(disconnected).toMatchObject({ ok: false, error: 'OneBot WebSocket is not connected' });
    expect(disconnected.deliveryUnknown).toBeUndefined();

    // 1. Wrong Bearer token is rejected with 401
    const badAuthErr = await new Promise<Error | null>((resolve) => {
      const badWs = new WebSocket(`ws://127.0.0.1:${boundPort}/onebot/v11/ws`, {
        headers: { Authorization: 'Bearer wrong-tok' },
      });
      badWs.once('error', (err) => resolve(err));
      badWs.once('open', () => {
        badWs.close();
        resolve(null);
      });
    });
    expect(badAuthErr).not.toBeNull();

    // 2. Valid Bearer token connects and exchanges actions & events
    const receivedActions: Array<{ action: string; params: Record<string, unknown>; echo: string }> = [];
    const clientWs = new WebSocket(`ws://127.0.0.1:${boundPort}/onebot/v11/ws`, {
      headers: { Authorization: 'Bearer secret-tok' },
    });
    cleanups.push(() => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });

    const waitSendGroupMsg = new Promise<Record<string, unknown>>((resolve) => {
      clientWs.on('message', (buf) => {
        const msg = JSON.parse(buf.toString('utf8')) as {
          action: string;
          params: Record<string, unknown>;
          echo: string;
        };
        receivedActions.push(msg);

        if (msg.action === 'get_version_info') {
          clientWs.send(
            JSON.stringify({
              status: 'ok',
              retcode: 0,
              echo: msg.echo,
              data: { app_name: 'NapCat.Onebot', app_version: '4.1.0', protocol_version: '11' },
            }),
          );
        } else if (msg.action === 'can_send_image' || msg.action === 'can_send_record') {
          const wording = msg.action === 'can_send_image' ? 'NERONET_ACTION_DISABLED' : 'NERONET_ACTION_NOT_SUPPORTED';
          clientWs.send(JSON.stringify({ status: 'failed', retcode: 1404, wording, echo: msg.echo }));
        } else if (msg.action === 'fetch_ptt_text') {
          clientWs.send(JSON.stringify({ status: 'ok', retcode: 0, echo: msg.echo, data: { result: { ptt_text: '  语音转写  ' } } }));
        } else if (msg.action === 'get_group_info') {
          actionsSeen.push('get_group_info');
          clientWs.send(
            JSON.stringify({
              status: 'ok',
              retcode: 0,
              echo: msg.echo,
              data: { group_name: 'DevGroup' },
            }),
          );
        } else if (msg.action === 'send_group_msg') {
          clientWs.send(JSON.stringify({ status: 'ok', retcode: 0, echo: msg.echo, data: { message_id: 9001 } }));
          resolve(msg.params);
        } else {
          clientWs.send(
            JSON.stringify({
              status: 'ok',
              retcode: 0,
              echo: msg.echo,
              data: { ok: true, echoed: msg.action },
            }),
          );
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      clientWs.once('open', () => resolve());
      clientWs.once('error', reject);
    });

    // Give version probe a tick to settle
    await new Promise((r) => setTimeout(r, 40));
    actionsSeen.push('get_version_info');
    await expect(ctx.platform.fetchVoiceTranscript('onebot', '123', new AbortController().signal)).resolves.toBe('语音转写');
    expect(receivedActions.find(({ action }) => action === 'fetch_ptt_text')?.params).toEqual({ message_id: 123 });

    // Send group @Bot message
    clientWs.send(
      JSON.stringify({
        post_type: 'message',
        message_type: 'group',
        self_id: 10000,
        group_id: 55555,
        user_id: 20002,
        message_id: 777,
        sender: { card: 'Ken', role: 'member' },
        message: [
          { type: 'at', data: { qq: '10000' } },
          { type: 'text', data: { text: '你好栞汐' } },
        ],
      }),
    );

    const sentParams = await waitSendGroupMsg;
    expect(sentParams.group_id).toBe(55555);
    const segs = sentParams.message as Array<{ type: string; data: Record<string, unknown> }>;
    // Group reply quotes original message by default
    expect(segs[0]).toEqual({ type: 'reply', data: { id: '777' } });
    expect(String(segs[1].data.text)).toContain('echo:你好栞汐');
    // 适配器出站前仍会解析群名（供引用/装饰上下文），只是不再由 v1 流水线拼 prompt。
    expect(actionsSeen).toContain('get_group_info');

    // callRawAction bridges arbitrary OneBot API via echo correlation
    const banRes = await ctx.platform.callRawAction('onebot', 'get_friend_list', {});
    expect(banRes).toEqual({ ok: true, echoed: 'get_friend_list' });
    await expect(ctx.platform.callRawAction('onebot', 'can_send_image', {})).rejects.toMatchObject({ code: 'ACTION_DISABLED' });
    await expect(ctx.platform.callRawAction('onebot', 'can_send_record', {})).rejects.toMatchObject({ code: 'ACTION_UNSUPPORTED' });

    // Notice event propagates to bot/platform-event
    const noticePromise = new Promise<PlatformNoticeEvent>((resolve) => {
      ctx.once('bot/platform-event', (ev) => resolve(ev));
    });
    clientWs.send(
      JSON.stringify({
        post_type: 'notice',
        notice_type: 'group_increase',
        group_id: 55555,
        user_id: 30003,
      }),
    );
    const notice = await noticePromise;
    expect(notice.kind).toBe('group_increase');
    expect(notice.groupId).toBe('55555');
  });

  it('P0-3: strips untrusted local path and file:// image segments, keeping only valid http(s) URLs', async () => {
    const raw: OneBotRawMessage = {
      post_type: 'message',
      message_type: 'private',
      self_id: '10000',
      user_id: '20002',
      message: [
        { type: 'image', data: { path: '/app/data/endpoints.json' } },
        { type: 'image', data: { file: 'file:///app/data/system.json' } },
        { type: 'image', data: { url: 'file:///etc/passwd' } },
        {
          type: 'image',
          data: {
            url: 'https://cdn.example.com/safe.png',
            path: '/app/data/endpoints.json',
            file: 'file:///app/data/memory.db',
          },
        },
        { type: 'image', data: { file: 'http://cdn.example.com/fallback.jpg' } },
      ],
    };

    const ev = await normalizeOneBotMessage({
      raw,
      selfId: '10000',
      replyFn: async () => {},
    });

    expect(ev.images).toEqual([
      { url: 'https://cdn.example.com/safe.png' },
      { url: 'http://cdn.example.com/fallback.jpg' },
    ]);
    for (const img of ev.images ?? []) {
      expect(img.path).toBeUndefined();
    }

    // CQ string form with file:// must also never produce path
    const cqEv = await normalizeOneBotMessage({
      raw: {
        post_type: 'message',
        message_type: 'private',
        self_id: '10000',
        user_id: '20002',
        message: '[CQ:image,file=file:///app/data/endpoints.json,path=/etc/passwd]',
      },
      selfId: '10000',
      replyFn: async () => {},
    });
    expect(cqEv.images).toBeUndefined();
  });

  it('P0-6: parses unclosed CQ code payloads with 50x ",a=1" in linear time (<50ms)', () => {
    const malicious1 = `[CQ:x${',a=1'.repeat(50)}`;
    const malicious2 = `[CQ:x${',a=1=2'.repeat(50)}`;

    const t0 = performance.now();
    const segs1 = parseSegments(malicious1);
    const segs2 = parseSegments(malicious2);
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(50);
    expect(segs1).toEqual([{ type: 'text', data: { text: malicious1 } }]);
    expect(segs2).toEqual([{ type: 'text', data: { text: malicious2 } }]);

    // Valid CQ code with query "=" and escaped commas still parses accurately
    const valid = parseSegments(
      'hi [CQ:image,url=https://a.com/x?k=1&amp;v=2,file=a&#44;b.png] bye',
    );
    expect(valid).toEqual([
      { type: 'text', data: { text: 'hi ' } },
      { type: 'image', data: { url: 'https://a.com/x?k=1&v=2', file: 'a,b.png' } },
      { type: 'text', data: { text: ' bye' } },
    ]);
  });

  it('P1-6: replacing reverse WS connection does not abort new socket pendingActions or heartbeat, and handles EADDRINUSE', async () => {
    const ctx = new Context();
    await ctx.plugin(pipelinePlugin, {});
    ctx.provide('platform', createPlatformManager());

    let boundPort = 0;
    const listeningReady = new Promise<void>((resolve) => {
      void ctx.plugin(onebotPlugin, {
        mode: 'reverse',
        reverseHost: '127.0.0.1',
        reversePort: 0,
        reversePath: '/onebot/v11/ws',
        actionTimeoutMs: 3000,
        heartbeatTimeoutMs: 5000,
        onReverseListening: (port) => {
          boundPort = port;
          resolve();
        },
      });
    });
    cleanups.push(() => ctx.root.fiber.dispose());
    await listeningReady;

    // 1. Connect old socket ws1
    const ws1 = new WebSocket(`ws://127.0.0.1:${boundPort}/onebot/v11/ws`);
    cleanups.push(() => {
      if (ws1.readyState === WebSocket.OPEN || ws1.readyState === WebSocket.CONNECTING) {
        ws1.terminate();
      }
    });
    await new Promise<void>((resolve, reject) => {
      ws1.once('open', () => resolve());
      ws1.once('error', reject);
    });
    ws1.send(JSON.stringify({ post_type: 'meta_event', meta_event_type: 'heartbeat', interval: 5000 }));
    await new Promise((r) => setTimeout(r, 20));

    // 2. Connect new socket ws2 which replaces ws1; answer actions on ws2 asynchronously
    const ws1Closed = new Promise<void>((resolve) => ws1.once('close', () => resolve()));
    const ws2 = new WebSocket(`ws://127.0.0.1:${boundPort}/onebot/v11/ws`);
    cleanups.push(() => {
      if (ws2.readyState === WebSocket.OPEN || ws2.readyState === WebSocket.CONNECTING) {
        ws2.terminate();
      }
    });
    ws2.on('message', (buf) => {
      const msg = JSON.parse(buf.toString('utf8')) as { action: string; echo: string };
      // Delay slightly so ws1's close event fires while ws2's action is in-flight
      setTimeout(() => {
        if (ws2.readyState === WebSocket.OPEN) {
          ws2.send(JSON.stringify({ status: 'ok', retcode: 0, echo: msg.echo, data: { action: msg.action } }));
        }
      }, 30);
    });
    await new Promise<void>((resolve, reject) => {
      ws2.once('open', () => resolve());
      ws2.once('error', reject);
    });

    // Trigger action on ws2 right as ws1 closes
    const [actionResult] = await Promise.all([
      ctx.platform.callRawAction('onebot', 'get_group_info', { group_id: 55555 }),
      ws1Closed,
    ]);
    expect(actionResult).toEqual({ action: 'get_group_info' });

    // 2b. Verify ws1 close does NOT cancel ws2's heartbeat watchdog (ws2 still times out with 4000)
    let hbPort = 0;
    const hbTransport = new OneBotWsTransport({
      mode: 'reverse',
      reverseHost: '127.0.0.1',
      reversePort: 0,
      reversePath: '/hb',
      accessToken: '',
      reconnectBaseMs: 50,
      reconnectMaxMs: 100,
      heartbeatTimeoutMs: 120,
      onReverseListening: (p) => {
        hbPort = p;
      },
      onFrame: () => {},
      onConnected: () => {
        hbTransport.resetHeartbeatWatchdog(120);
      },
      onDisconnected: () => {},
    });
    cleanups.push(() => hbTransport.dispose());
    hbTransport.start();
    while (!hbPort) await new Promise((r) => setTimeout(r, 10));

    const hbWs1 = new WebSocket(`ws://127.0.0.1:${hbPort}/hb`);
    await new Promise<void>((resolve, reject) => {
      hbWs1.once('open', () => resolve());
      hbWs1.once('error', reject);
    });
    const hbWs2 = new WebSocket(`ws://127.0.0.1:${hbPort}/hb`);
    const hbWs2CloseCode = new Promise<number>((resolve) => hbWs2.once('close', (code) => resolve(code)));
    await new Promise<void>((resolve, reject) => {
      hbWs2.once('open', () => resolve());
      hbWs2.once('error', reject);
    });
    // If hbWs1's close erroneously cleared heartbeatTimer, hbWs2 would never receive close code 4000
    expect(await hbWs2CloseCode).toBe(4000);

    // 3. Port conflict on reverse server must be caught via error listener instead of crashing
    const conflictErr = await new Promise<Error>((resolve) => {
      const conflictTransport = new OneBotWsTransport({
        mode: 'reverse',
        reverseHost: '127.0.0.1',
        reversePort: boundPort,
        reversePath: '/onebot/v11/ws',
        accessToken: '',
        reconnectBaseMs: 50,
        reconnectMaxMs: 100,
        onServerError: (err) => resolve(err),
        onFrame: () => {},
        onConnected: () => {},
        onDisconnected: () => {},
      });
      cleanups.push(() => conflictTransport.dispose());
      conflictTransport.start();
    });
    expect(conflictErr.message).toMatch(/EADDRINUSE|address already in use/i);

    // 4. Forward transport replacing a CONNECTING socket terminates it cleanly without extra reconnects
    const stallServer = http.createServer();
    await new Promise<void>((resolve) => stallServer.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          stallServer.closeAllConnections?.();
          stallServer.close(() => resolve());
        }),
    );
    const stallAddr = stallServer.address();
    const stallPort = typeof stallAddr === 'object' && stallAddr ? stallAddr.port : 0;

    const wssReal = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((resolve) => wssReal.once('listening', () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => wssReal.close(() => resolve())));
    const realAddr = wssReal.address();
    const realPort = typeof realAddr === 'object' && realAddr ? realAddr.port : 0;

    let disconnectedCount = 0;
    const fwdTransport = new OneBotWsTransport({
      mode: 'forward',
      wsUrl: `ws://127.0.0.1:${stallPort}`,
      reverseHost: '127.0.0.1',
      reversePort: 0,
      reversePath: '/',
      accessToken: '',
      reconnectBaseMs: 5000,
      reconnectMaxMs: 5000,
      onFrame: () => {},
      onConnected: () => {},
      onDisconnected: () => {
        disconnectedCount++;
      },
    });
    cleanups.push(() => fwdTransport.dispose());
    fwdTransport.start();
    // Wait briefly so connectingSocket is in CONNECTING state (stallServer never answers upgrade)
    await new Promise((r) => setTimeout(r, 20));
    const goodSocket = new WebSocket(`ws://127.0.0.1:${realPort}`);
    cleanups.push(() => {
      if (goodSocket.readyState === WebSocket.OPEN) goodSocket.close();
    });
    await new Promise<void>((resolve, reject) => {
      goodSocket.once('open', () => resolve());
      goodSocket.once('error', reject);
    });
    // Attaching a live socket cancels any CONNECTING socket without triggering onDisconnected
    (fwdTransport as unknown as { attachSocket(ws: WebSocket): void }).attachSocket(goodSocket);
    await new Promise((r) => setTimeout(r, 30));
    expect(disconnectedCount).toBe(0);
    expect(fwdTransport.isOpen).toBe(true);
  });

  it('computes capped exponential backoff for reverse listen retries', () => {
    expect(reverseListenRetryDelay(1000, 0)).toBe(1000);
    expect(reverseListenRetryDelay(1000, 1)).toBe(2000);
    expect(reverseListenRetryDelay(1000, 3)).toBe(8000);
    expect(reverseListenRetryDelay(1000, 5)).toBe(32_000);
    expect(reverseListenRetryDelay(1000, 10)).toBe(60_000);
    expect(reverseListenRetryDelay(1000, 999)).toBe(60_000);
  });

  it('applies handshakeTimeoutMs config to forward WS (default 10s) so stalled handshakes reconnect', async () => {
    expect(onebotPlugin.schema.fields.handshakeTimeoutMs?.default).toBe(10_000);
    const stalledSockets: net.Socket[] = [];
    let connectionCount = 0;
    const stallServer = net.createServer((socket) => {
      connectionCount++;
      stalledSockets.push(socket);
    });
    await new Promise<void>((resolve) => stallServer.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          for (const socket of stalledSockets) socket.destroy();
          stallServer.close(() => resolve());
        }),
    );
    const addr = stallServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    cleanups.push(() => errSpy.mockRestore());

    const ctx = new Context();
    await ctx.plugin(pipelinePlugin, {});
    ctx.provide('platform', createPlatformManager());
    cleanups.push(() => ctx.root.fiber.dispose());
    void ctx.plugin(onebotPlugin, {
      mode: 'forward',
      wsUrl: `ws://127.0.0.1:${port}`,
      handshakeTimeoutMs: 80,
      reconnectBaseMs: 20,
      reconnectMaxMs: 40,
    });

    const deadline = Date.now() + 3000;
    while (connectionCount < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(connectionCount).toBeGreaterThanOrEqual(2);
  });

  it('retries forward WS when the upgrade handshake stalls (handshakeTimeout instead of permanent CONNECTING)', async () => {
    // 裸 TCP server：接受连接但永不发 Upgrade 响应，模拟协议端假死/端口被非 WS 服务占用。
    const stalledSockets: net.Socket[] = [];
    let connectionCount = 0;
    const stallServer = net.createServer((socket) => {
      connectionCount++;
      stalledSockets.push(socket);
    });
    await new Promise<void>((resolve) => stallServer.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          for (const socket of stalledSockets) socket.destroy();
          stallServer.close(() => resolve());
        }),
    );
    const addr = stallServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    cleanups.push(() => errSpy.mockRestore());
    const transport = new OneBotWsTransport({
      mode: 'forward',
      wsUrl: `ws://127.0.0.1:${port}`,
      reverseHost: '127.0.0.1',
      reversePort: 0,
      reversePath: '/',
      accessToken: '',
      reconnectBaseMs: 20,
      reconnectMaxMs: 40,
      handshakeTimeoutMs: 100,
      onFrame: () => {},
      onConnected: () => {},
      onDisconnected: () => {},
    });
    cleanups.push(() => transport.dispose());
    transport.start();

    // 旧实现没有握手超时：TCP 连上后永久 CONNECTING，不会出现第二条连接，也不会重连。
    const deadline = Date.now() + 3000;
    while (connectionCount < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(connectionCount).toBeGreaterThanOrEqual(2);
    expect(transport.isOpen).toBe(false);
    expect(errSpy.mock.calls.some((call) => String(call[0]).includes('connect error'))).toBe(true);
  });

  it('retries reverse listen with exponential backoff until the port becomes free (never permanently offline)', async () => {
    const blocker = http.createServer((_req, res) => {
      res.writeHead(503);
      res.end('busy');
    });
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve()));
    const addr = blocker.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    let serverErrorCount = 0;
    let resolveListening: (boundPort: number) => void = () => {};
    const listening = new Promise<number>((resolve) => {
      resolveListening = resolve;
    });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    cleanups.push(() => errSpy.mockRestore());
    const transport = new OneBotWsTransport({
      mode: 'reverse',
      reverseHost: '127.0.0.1',
      reversePort: port,
      reversePath: '/onebot/v11/ws',
      accessToken: '',
      reconnectBaseMs: 20,
      reconnectMaxMs: 100,
      onServerError: () => {
        serverErrorCount++;
      },
      onReverseListening: (boundPort) => resolveListening(boundPort),
      onFrame: () => {},
      onConnected: () => {},
      onDisconnected: () => {},
    });
    cleanups.push(() => transport.dispose());
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          blocker.closeAllConnections?.();
          blocker.close(() => resolve());
        }),
    );
    transport.start();

    // 先确认 EADDRINUSE 被捕获（而不是崩溃/永久放弃），再释放端口。
    const deadline = Date.now() + 3000;
    while (serverErrorCount < 1 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(serverErrorCount).toBeGreaterThanOrEqual(1);
    blocker.closeAllConnections?.();
    await new Promise<void>((resolve) => blocker.close(() => resolve()));

    // 旧实现没有 listen 重试：端口释放后依旧永久离线，这个 promise 永远不会 settle。
    const bound = await Promise.race([
      listening,
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error('reverse listen never recovered')), 3000),
      ),
    ]);
    expect(bound).toBe(port);
  });

  it('P1-7: drops message_sent and self echo before ingress unless allowSelfMessage is enabled', async () => {
    const runScenario = async (allowSelfMessage: boolean) => {
      const ctx = new Context();
      await ctx.plugin(pipelinePlugin, {});
      ctx.provide('platform', createPlatformManager());
      const observed: UnifiedMessageEvent[] = [];
      ctx.provide('ingress', {
        async submit(ev: UnifiedMessageEvent) {
          ctx.emit('bot/message-observe', ev);
        },
        async deliver() {},
      });
      ctx.on('bot/message-observe', (ev) => {
        observed.push(ev);
      });

      let boundPort = 0;
      const ready = new Promise<void>((resolve) => {
        void ctx.plugin(onebotPlugin, {
          mode: 'reverse',
          reverseHost: '127.0.0.1',
          reversePort: 0,
          reversePath: '/onebot/v11/ws',
          allowSelfMessage,
          onReverseListening: (port) => {
            boundPort = port;
            resolve();
          },
        });
      });
      cleanups.push(() => ctx.root.fiber.dispose());
      await ready;

      const clientWs = new WebSocket(`ws://127.0.0.1:${boundPort}/onebot/v11/ws`);
      cleanups.push(() => {
        if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
      });
      await new Promise<void>((resolve, reject) => {
        clientWs.once('open', () => resolve());
        clientWs.once('error', reject);
      });

      // Establish selfId via heartbeat
      clientWs.send(
        JSON.stringify({
          post_type: 'meta_event',
          meta_event_type: 'heartbeat',
          self_id: 10000,
        }),
      );
      // message_sent 是 Bot 自己发出的回显，任何情况下都不该重新入站。
      clientWs.send(
        JSON.stringify({
          post_type: 'message_sent',
          message_type: 'group',
          group_id: 55555,
          user_id: 10000,
          message_id: 100,
          message: [{ type: 'text', data: { text: 'sent echo' } }],
        }),
      );
      // Send self-echo message (user_id === self_id)
      clientWs.send(
        JSON.stringify({
          post_type: 'message',
          message_type: 'group',
          group_id: 55555,
          group_name: 'EchoTestGroup',
          user_id: 10000,
          message_id: 101,
          message: [{ type: 'text', data: { text: 'bot echo' } }],
        }),
      );
      // Send normal user message
      clientWs.send(
        JSON.stringify({
          post_type: 'message',
          message_type: 'group',
          group_id: 55555,
          group_name: 'EchoTestGroup',
          user_id: 20002,
          message_id: 102,
          message: [{ type: 'text', data: { text: 'user hello' } }],
        }),
      );

      await new Promise((r) => setTimeout(r, 80));
      return observed.map(({ senderId, text, synthetic }) => ({ senderId, text, synthetic }));
    };

    const user = { senderId: '20002', text: 'user hello', synthetic: undefined };
    expect(await runScenario(false)).toEqual([user]);
    expect(await runScenario(true)).toEqual([{ senderId: '10000', text: 'bot echo', synthetic: true }, user]);
  });

  it('builds rich outbound segments (face/record/file/json/share) and keeps them inside forward nodes', () => {
    const rich = {
      text: '富消息',
      ats: ['30003'],
      faces: [123],
      records: ['/data/voice.amr'],
      files: [{ name: '报表.csv', file: 'https://cdn.example.com/r.csv' }],
      jsonCards: ['{"app":"com.example.card"}'],
      shares: [{ url: 'https://example.com', title: '示例', content: '描述' }],
    } satisfies ReplyContent;
    const direct = buildOneBotSendRequest({ sessionId: 'group:88888', selfId: '20000', content: rich });
    expect(direct.action).toBe('send_group_msg');
    expect(direct.params.message).toEqual([
      { type: 'at', data: { qq: '30003' } },
      { type: 'text', data: { text: '富消息' } },
      { type: 'face', data: { id: '123' } },
      { type: 'record', data: { file: 'file:///data/voice.amr' } },
      { type: 'json', data: { data: '{"app":"com.example.card"}' } },
      { type: 'share', data: { url: 'https://example.com', title: '示例', content: '描述' } },
    ]);

    const forward = buildOneBotSendRequest({
      sessionId: 'group:88888', selfId: '20000', content: { ...rich, forwardNodes: [{ text: '节点', faces: [1] }] },
    });
    expect(forward.action).toBe('send_group_forward_msg');
  });

  it('builds multi-node forwardNodes requests (group/private, custom uin/name/images, fallback, top-level coexistence) and string/boolean quote', () => {
    // 1. Group forwardNodes coexisting with top-level text & images, plus custom/fallback uin & empty node skipping
    const groupFwd = buildOneBotSendRequest({
      sessionId: 'group:88888',
      selfId: '20000',
      content: {
        text: '汇总报告',
        images: ['https://cdn.example.com/top.png'],
        forwardNodes: [
          {
            uin: '123456',
            name: 'Alice',
            text: '第一条',
            images: ['base64://AAA', '/data/local.png'],
          },
          {
            uin: 'not-numeric',
            text: '回退节点',
            images: ['file:///abs/pic.jpg'],
          },
          {},
        ],
      },
    });
    expect(groupFwd).toEqual({
      action: 'send_group_forward_msg',
      params: {
        group_id: 88888,
        messages: [
          {
            type: 'node',
            data: {
              name: 'Kenshio',
              uin: '20000',
              content: [
                { type: 'text', data: { text: '汇总报告' } },
                { type: 'image', data: { file: 'https://cdn.example.com/top.png' } },
              ],
            },
          },
          {
            type: 'node',
            data: {
              name: 'Alice',
              uin: '123456',
              content: [
                { type: 'text', data: { text: '第一条' } },
                { type: 'image', data: { file: 'base64://AAA' } },
                { type: 'image', data: { file: 'file:///data/local.png' } },
              ],
            },
          },
          {
            type: 'node',
            data: {
              name: 'Kenshio',
              uin: '20000',
              content: [
                { type: 'text', data: { text: '回退节点' } },
                { type: 'image', data: { file: 'file:///abs/pic.jpg' } },
              ],
            },
          },
        ],
      },
    });

    // 2. Private forwardNodes without top-level text and fallback to default '10000' when selfId is non-numeric
    const privFwd = buildOneBotSendRequest({
      sessionId: 'private:77777',
      selfId: 'bot-non-num',
      content: {
        forwardNodes: [{ uin: 'abc', name: 'Bob', text: '私聊合并转发' }],
      },
    });
    expect(privFwd).toEqual({
      action: 'send_private_forward_msg',
      params: {
        user_id: 77777,
        messages: [
          {
            type: 'node',
            data: {
              name: 'Bob',
              uin: '10000',
              content: [{ type: 'text', data: { text: '私聊合并转发' } }],
            },
          },
        ],
      },
    });

    // 3. Explicit string quote takes precedence over replyToMessageId and works without replyToMessageId
    const explicitQuote = buildOneBotSendRequest({
      sessionId: 'group:88888',
      replyToMessageId: '111',
      content: { text: '精准引用', quote: ' 987654 ' },
    });
    expect(explicitQuote).toEqual({
      action: 'send_group_msg',
      params: {
        group_id: 88888,
        message: [
          { type: 'reply', data: { id: '987654' } },
          { type: 'text', data: { text: '精准引用' } },
        ],
      },
    });

    const proactiveQuote = buildOneBotSendRequest({
      sessionId: 'private:77777',
      content: { text: '主动推送引用', quote: '987654' },
    });
    expect(proactiveQuote).toEqual({
      action: 'send_private_msg',
      params: {
        user_id: 77777,
        message: [
          { type: 'reply', data: { id: '987654' } },
          { type: 'text', data: { text: '主动推送引用' } },
        ],
      },
    });

    // 4. Boolean quote compatibility: true uses replyToMessageId, false disables reply segment
    const boolTrueQuote = buildOneBotSendRequest({
      sessionId: 'group:88888',
      replyToMessageId: '321',
      content: { text: '兼容引用', quote: true },
    });
    expect(boolTrueQuote.params.message).toEqual([
      { type: 'reply', data: { id: '321' } },
      { type: 'text', data: { text: '兼容引用' } },
    ]);

    const boolFalseQuote = buildOneBotSendRequest({
      sessionId: 'group:88888',
      replyToMessageId: '321',
      content: { text: '不引用', quote: false },
    });
    expect(boolFalseQuote.params.message).toEqual([{ type: 'text', data: { text: '不引用' } }]);
  });

  it('supports proactive pipeline.sendMessage with string quote and forwardNodes over reverse WS', async () => {
    const ctx = new Context();
    await ctx.plugin(pipelinePlugin, {});
    ctx.provide('platform', createPlatformManager());

    let boundPort = 0;
    const ready = new Promise<void>((resolve) => {
      void ctx.plugin(onebotPlugin, {
        mode: 'reverse',
        reverseHost: '127.0.0.1',
        reversePort: 0,
        reversePath: '/onebot/v11/ws',
        actionTimeoutMs: 3000,
        onReverseListening: (port) => {
          boundPort = port;
          resolve();
        },
      });
    });
    cleanups.push(() => ctx.root.fiber.dispose());
    await ready;

    const actions: Array<{ action: string; params: Record<string, unknown> }> = [];
    const deliveryAbort = new AbortController();
    const clientWs = new WebSocket(`ws://127.0.0.1:${boundPort}/onebot/v11/ws`);
    cleanups.push(() => {
      if (clientWs.readyState === WebSocket.OPEN) clientWs.close();
    });
    clientWs.on('message', (buf) => {
      const msg = JSON.parse(buf.toString('utf8')) as {
        action: string;
        params: Record<string, unknown>;
        echo: string;
      };
      actions.push({ action: msg.action, params: msg.params });
      if (msg.action === 'upload_group_file') {
        if (msg.params.name === 'first.txt') deliveryAbort.abort(new Error('delivery cancelled during upload'));
        if (msg.params.name === 'rejected.txt') {
          clientWs.send(JSON.stringify({ status: 'failed', retcode: 100, echo: msg.echo }));
        }
        return;
      }
      if (msg.params.message instanceof Array && msg.params.message.some((segment) => segment?.type === 'file')) {
        clientWs.send(JSON.stringify({ status: 'failed', retcode: 100, echo: msg.echo }));
        return;
      }
      clientWs.send(JSON.stringify({ status: 'ok', retcode: 0, echo: msg.echo, data: { message_id: 1 } }));
    });
    await new Promise<void>((resolve, reject) => {
      clientWs.once('open', () => resolve());
      clientWs.once('error', reject);
    });

    clientWs.send(
      JSON.stringify({ post_type: 'meta_event', meta_event_type: 'heartbeat', self_id: 10086 }),
    );
    await new Promise((r) => setTimeout(r, 30));

    await ctx.platform.deliverToSession('onebot', 'group:55555', {
      text: '主动引用历史消息',
      quote: '987654',
    });
    await ctx.platform.deliverToSession('onebot', 'private:20002', {
      forwardNodes: [{ uin: '30003', name: '小助手', text: '主动合并转发' }],
    });

    const quoteAction = actions.find((a) => a.action === 'send_group_msg');
    expect(quoteAction?.params).toEqual({
      group_id: 55555,
      message: [
        { type: 'reply', data: { id: '987654' } },
        { type: 'text', data: { text: '主动引用历史消息' } },
      ],
    });

    const fwdAction = actions.find((a) => a.action === 'send_private_forward_msg');
    expect(fwdAction?.params).toEqual({
      user_id: 20002,
      messages: [
        {
          type: 'node',
          data: {
            name: '小助手',
            uin: '30003',
            content: [{ type: 'text', data: { text: '主动合并转发' } }],
          },
        },
      ],
    });

    const actionsBeforeUpload = actions.length;
    const delivery = await ctx.platform.deliver({
      scopeKey: 'qq:group:55555',
      adapterId: 'onebot',
      signal: deliveryAbort.signal,
      content: { files: [{ name: 'first.txt', file: 'base64://Zg==' }, { name: 'second.txt', file: 'base64://cw==' }] },
    });
    expect(delivery.ok).toBe(false);
    expect(delivery.deliveryUnknown).toBe(true);
    expect(actions.slice(actionsBeforeUpload).map(({ action }) => action)).toEqual(['upload_group_file']);

    const actionsBeforeRejection = actions.length;
    const rejected = await ctx.platform.deliver({
      scopeKey: 'qq:group:55555',
      adapterId: 'onebot',
      content: { files: [{ name: 'rejected.txt', file: 'base64://Zg==' }] },
    });
    expect(rejected).toMatchObject({ ok: false, error: 'OneBot file upload and fallback failed' });
    expect(actions.slice(actionsBeforeRejection).map(({ action }) => action)).toEqual(['upload_group_file', 'send_group_msg']);
  });
  it('parses get_msg/get_forward_msg payloads into safe reply/forward summaries', () => {
    const reply = resolveReplyFromRaw({
      message_id: 42,
      user_id: 7,
      sender: { nickname: 'Alice' },
      message: [
        { type: 'text', data: { text: '引用正文' } },
        { type: 'image', data: { url: 'https://img/1.png' } },
        { type: 'image', data: { url: 'https://img/2.png' } },
        { type: 'image', data: { url: 'https://img/3.png' } },
        { type: 'record', data: { file: 'https://audio/1.amr' } },
      ],
    }, 'fallback');
    expect(reply).toMatchObject({ messageId: '42', senderName: 'Alice', text: '引用正文 [语音]' });
    expect(reply.images).toEqual(['https://img/1.png', 'https://img/2.png']);
    expect(reply.flags).toContain('语音');

    const nodes = resolveForwardFromRaw({
      messages: [
        {
          sender: { nickname: 'Bob' },
          message: [{ type: 'text', data: { text: '节点一' } }, { type: 'image', data: { url: 'https://img/f.png' } }],
        },
        {
          sender: { card: 'Carol' },
          message: [{ type: 'text', data: { text: '节点二' } }, { type: 'forward', data: { id: 'nested' } }],
        },
      ],
    });
    expect(nodes).toHaveLength(2);
    expect(nodes?.[0]).toMatchObject({ senderName: 'Bob', text: '节点一' });
    expect(nodes?.[0]?.images).toEqual(['https://img/f.png']);
    expect(nodes?.[1]?.forwardId).toBe('nested');

    const nodeArray = resolveForwardFromRaw({
      message: [
        { type: 'node', data: { sender: { nickname: 'D' }, content: [{ type: 'text', data: { text: '内联节点' } }] } },
      ],
    });
    expect(nodeArray?.[0]).toMatchObject({ senderName: 'D', text: '内联节点' });
  });

  it.each(['reply', 'forward'] as const)('resolves an opaque OneBot %s image ID through get_image', async (source) => {
    const message = [
      { type: 'image', data: { file: 'file:///tmp/image.png' } },
      { type: 'image', data: { file: 'C:\\local\\image.png' } },
      { type: 'image', data: { file: '/tmp/image.png' } },
      { type: 'image', data: { file: 'onebot_image-id.png' } },
    ];
    const reply = resolveReplyFromRaw({ message, sender: { nickname: 'Alice' } }, 'id');
    const forward = resolveForwardFromRaw({ messages: [{ message, sender: { nickname: 'Alice' } }] });
    expect(reply.images).toEqual(['onebot_image-id.png']);
    expect(forward?.[0]?.images).toEqual(['onebot_image-id.png']);
    const callRawAction = vi.fn(async () => ({ data: { url: 'https://img.example.com/resolved.png' } }));
    const result = await expandMessageReferences({
      adapterId: 'onebot',
      ...(source === 'reply' ? { replyToId: 'id' } : { forwardIds: ['id'] }),
      platform: {
        resolveReplyMessage: async () => reply,
        resolveForwardMessage: async () => forward,
        callRawAction,
      } as unknown as Parameters<typeof expandMessageReferences>[0]['platform'],
    });
    expect(callRawAction).toHaveBeenCalledExactlyOnceWith('onebot', 'get_image', { file: 'onebot_image-id.png' }, expect.any(Object));
    expect(result.images).toEqual(['https://img.example.com/resolved.png']);
  });

});
