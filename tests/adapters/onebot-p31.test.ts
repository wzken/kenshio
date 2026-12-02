import { describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { Context } from '../../src/contracts.ts';
import * as onebotPlugin from '../../src/plugins/adapter-onebot/index.ts';
import { ONEBOT_ACTIONS } from '../../src/plugins/adapter-onebot/index.ts';
import {
  buildOneBotSendPlan,
  normalizeOneBotMessage,
  normalizeOneBotNotice,
  waitForSegmentDelay,
} from '../../src/plugins/adapter-onebot/normalize.ts';
import { PACK_DEFS } from '../../plugins/ext-qq-actions/defs.ts';
import { createPlatformManager } from '../../src/runtime/platform-manager.ts';

describe('P3.1 adapter-onebot 动作白名单', () => {
  it('覆盖 ext-qq-actions 全部合法动作与 P3.1 新增协议动作', () => {
    const supported = new Set<string>(ONEBOT_ACTIONS);

    for (const def of PACK_DEFS) {
      for (const action of def.actions) {
        expect(supported.has(action), `${def.tool} 的 ${action} 未进入 OneBot 白名单`).toBe(true);
      }
    }
    for (const action of [
      'friend_poke',
      'create_group_file_folder',
      'delete_group_folder',
      'move_group_file',
      'rename_group_file',
      'fetch_ptt_text',
    ]) {
      expect(supported.has(action), `${action} 未进入 OneBot 白名单`).toBe(true);
    }
    expect(supported.size).toBe(ONEBOT_ACTIONS.length);
    expect(ONEBOT_ACTIONS.length).toBe(71);
  });

  it('危险凭据、重启、QQ 空间与私有流式动作永不暴露', () => {
    const supported = new Set<string>(ONEBOT_ACTIONS);
    for (const action of [
      'get_cookies',
      'get_csrf_token',
      'get_credentials',
      'set_restart',
      'bot_exit',
      'get_qzone_list',
      'send_qzone_msg',
      'send_online_file',
      'upload_file_stream',
      'download_file_stream',
    ]) {
      expect(supported.has(action), `${action} 不应进入白名单`).toBe(false);
    }
  });
});

describe('P3.1 adapter-onebot 入站归一化', () => {
  it('保留他人 @、@全体成员并置位 mentionsAll', async () => {
    const event = await normalizeOneBotMessage({
      raw: {
        post_type: 'message',
        message_type: 'group',
        self_id: 999,
        group_id: 100,
        user_id: 200,
        message_id: 'm-at',
        message: [
          { type: 'at', data: { qq: 'all' } },
          { type: 'at', data: { qq: '300', name: 'Alice' } },
          { type: 'text', data: { text: ' 开会了 ' } },
        ],
      },
      selfId: '999',
      replyFn: async () => {},
    });

    expect(event.mentionsAll).toBe(true);
    expect(event.isAtBot).toBe(false);
    expect(event.text).toBe('开会了 @全体成员 @Alice(300)');
  });

  it('profile_like 优先使用 operator_id，私聊 poke 兜底 sender_id', () => {
    const profileLike = normalizeOneBotNotice({
      post_type: 'notice',
      notice_type: 'notify',
      sub_type: 'profile_like',
      user_id: 999,
      operator_id: 123,
      target_id: 999,
    });
    expect(profileLike).toMatchObject({
      kind: 'profile_like',
      userId: '123',
      sessionId: 'private:123',
    });

    const privatePoke = normalizeOneBotNotice({
      post_type: 'notice',
      notice_type: 'notify',
      sub_type: 'poke',
      user_id: 999,
      sender_id: 321,
      target_id: 999,
    });
    expect(privatePoke).toMatchObject({
      kind: 'poke',
      userId: '321',
      sessionId: 'private:321',
    });
  });

  it('保留 notify 细分子类型并拆分在线文件收发', () => {
    expect(normalizeOneBotNotice({
      post_type: 'notice',
      notice_type: 'notify',
      sub_type: 'group_name',
      group_id: 100,
      user_id: 200,
    })?.kind).toBe('group_name');
    expect(normalizeOneBotNotice({
      post_type: 'notice',
      notice_type: 'notify',
      sub_type: 'input_status',
      group_id: 100,
      user_id: 200,
    })?.kind).toBe('input_status');
    expect(normalizeOneBotNotice({
      post_type: 'notice',
      notice_type: 'online_file',
      sub_type: 'send',
      group_id: 100,
      user_id: 200,
    })?.kind).toBe('online_file_send');
    expect(normalizeOneBotNotice({
      post_type: 'notice',
      notice_type: 'bot_offline',
      user_id: 999,
    })?.kind).toBe('bot_offline');
  });

  it('把 QQ JSON 分享卡片解析为标题、摘要与链接', async () => {
    const event = await normalizeOneBotMessage({
      raw: {
        post_type: 'message',
        message_type: 'group',
        group_id: 100,
        user_id: 200,
        message_id: 'm-card',
        message: [{
          type: 'json',
          data: {
            data: JSON.stringify({
              app: 'com.tencent.structmsg',
              meta: {
                news: {
                  title: '重构交接包',
                  desc: 'Phase 3 QQ 全链路',
                  jumpUrl: 'https://example.com/p3',
                },
              },
            }),
          },
        }],
      },
      replyFn: async () => {},
    });

    expect(event.text).toBe('[分享卡片] 重构交接包 | Phase 3 QQ 全链路 | https://example.com/p3');
  });
});

describe('P3.1 OneBot 分段发泡规划', () => {
  it('逐泡发送，仅首泡带引用与 @，延迟裁剪到 0~5000ms', () => {
    const plan = buildOneBotSendPlan({
      sessionId: 'group:100',
      replyToMessageId: '900',
      content: {
        text: '第一句。第二句！第三句？',
        segments: ['第一句。', '第二句！', '第三句？'],
        segmentDelaysMs: [100, 7777, -10],
        quote: true,
        ats: ['300'],
      },
    });

    expect(plan.requests).toHaveLength(3);
    expect(plan.delaysMs).toEqual([0, 5000, 0]);
    expect(plan.requests[0]?.params.message).toEqual([
      { type: 'reply', data: { id: '900' } },
      { type: 'at', data: { qq: '300' } },
      { type: 'text', data: { text: '第一句。' } },
    ]);
    expect(plan.requests[1]?.params.message).toEqual([
      { type: 'text', data: { text: '第二句！' } },
    ]);
    expect(plan.requests[2]?.params.message).toEqual([
      { type: 'text', data: { text: '第三句？' } },
    ]);
  });

  it('含图片、视频或转发时不拆泡', () => {
    const withImage = buildOneBotSendPlan({
      sessionId: 'group:100',
      content: {
        text: '第一句。第二句！',
        segments: ['第一句。', '第二句！'],
        images: ['https://example.com/a.png'],
      },
    });
    expect(withImage.requests).toHaveLength(1);
    expect(withImage.requests[0]?.params.message).toEqual([
      { type: 'text', data: { text: '第一句。第二句！' } },
      { type: 'image', data: { file: 'https://example.com/a.png' } },
    ]);

    const withForward = buildOneBotSendPlan({
      sessionId: 'group:100',
      content: {
        text: '第一句。第二句！',
        segments: ['第一句。', '第二句！'],
        forwardNodes: [{ name: 'Kenshio', text: '转发内容' }],
      },
    });
    expect(withForward.requests).toHaveLength(1);
    expect(withForward.requests[0]?.action).toBe('send_group_forward_msg');
  });

  it('泡间等待可被 AbortSignal 立即取消', async () => {
    const controller = new AbortController();
    const pending = waitForSegmentDelay(5000, controller.signal);
    controller.abort();
    await expect(pending).resolves.toBe(false);
  });

  it('反向 WS 端到端逐泡发送，回执只取首泡 message_id', async () => {
    const ctx = new Context();
    ctx.provide('pipeline', {
      registerTool: () => () => {},
      listTools: () => [],
    } as never);
    const platform = createPlatformManager();
    ctx.provide('platform', platform as never);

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
    await ready;
    const ws = new WebSocket(`ws://127.0.0.1:${boundPort}/onebot/v11/ws`);
    try {
      const actions: Array<{ action: string; params: Record<string, unknown>; responseId: number }> = [];
      let sentMessages = 0;
      ws.on('message', (buffer) => {
        const message = JSON.parse(buffer.toString('utf8')) as {
          action: string;
          params: Record<string, unknown>;
          echo: string;
        };
        if (message.action === 'send_group_msg') sentMessages += 1;
        const responseId = 9000 + sentMessages;
        actions.push({ action: message.action, params: message.params, responseId });
        ws.send(JSON.stringify({
          status: 'ok',
          retcode: 0,
          echo: message.echo,
          data: { message_id: responseId },
        }));
      });
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      ws.send(JSON.stringify({
        post_type: 'meta_event',
        meta_event_type: 'heartbeat',
        self_id: 10000,
      }));
      await new Promise((resolve) => setTimeout(resolve, 20));

      const receipt = await platform.deliverToSession('onebot', 'group:55555', {
        text: '第一句。第二句！第三句？',
        segments: ['第一句。', '第二句！', '第三句？'],
        segmentDelaysMs: [0, 0, 0],
        quote: '777',
        ats: ['300'],
      });

      const sends = actions.filter((item) => item.action === 'send_group_msg');
      expect(sends.map((item) => item.responseId)).toEqual([9001, 9002, 9003]);
      expect(sends.map((item) => item.action)).toEqual([
        'send_group_msg',
        'send_group_msg',
        'send_group_msg',
      ]);
      expect(sends[0]?.params.message).toEqual([
        { type: 'reply', data: { id: '777' } },
        { type: 'at', data: { qq: '300' } },
        { type: 'text', data: { text: '第一句。' } },
      ]);
      expect(sends.slice(1).map((item) => item.params.message)).toEqual([
        [{ type: 'text', data: { text: '第二句！' } }],
        [{ type: 'text', data: { text: '第三句？' } }],
      ]);
      expect(receipt.messageId).toBe('9001');
    } finally {
      ws.close();
      await ctx.root.fiber.dispose();
    }
  });
});
