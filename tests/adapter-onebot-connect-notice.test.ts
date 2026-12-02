import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { Context } from '../src/contracts.ts';
import * as loggingPlugin from '../src/plugins/logging/index.ts';
import * as onebotPlugin from '../src/plugins/adapter-onebot/index.ts';
import * as pipelinePlugin from '../src/engine/pipeline.ts';

/**
 * OneBot「接入提醒」：只写运行日志（WebUI 日志流可见），不私聊发消息。
 * 断开时写 warn；断开时间/原因会带进下一次接入日志。
 */
describe('adapter-onebot 接入提醒（日志）', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  interface LogEntry { level: string; plugin: string; message: string }

  async function setup() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-onebot-notice-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const ctx = new Context();
    const entries: LogEntry[] = [];
    ctx.on('log/entry', (entry) => entries.push(entry as LogEntry));
    await ctx.plugin(loggingPlugin, { dataDir: dir });
    await ctx.plugin(pipelinePlugin, {});
    cleanups.push(() => ctx.root.fiber.dispose());

    let boundPort = 0;
    const ready = new Promise<void>((resolve) => {
      void ctx.plugin(onebotPlugin, {
        mode: 'reverse',
        reverseHost: '127.0.0.1',
        reversePort: 0,
        reversePath: '/onebot/v11/ws',
        actionTimeoutMs: 2000,
        onReverseListening: (port: number) => {
          boundPort = port;
          resolve();
        },
      });
    });
    await ready;

    const actions: Array<{ action: string; params: Record<string, unknown> }> = [];
    const client = new WebSocket(`ws://127.0.0.1:${boundPort}/onebot/v11/ws`);
    cleanups.push(() => {
      if (client.readyState === WebSocket.OPEN) client.close();
    });
    client.on('message', (buf) => {
      const msg = JSON.parse(buf.toString('utf8')) as {
        action: string;
        params: Record<string, unknown>;
        echo: string;
      };
      actions.push({ action: msg.action, params: msg.params });
      const data =
        msg.action === 'get_version_info'
          ? { app_name: 'NapCat', app_version: '4.2.0', protocol_version: '11' }
          : msg.action === 'get_login_info'
            ? { user_id: 3047960238, nickname: '紫森Senno' }
            : { message_id: 1 };
      client.send(JSON.stringify({ status: 'ok', retcode: 0, echo: msg.echo, data }));
    });
    await new Promise<void>((resolve, reject) => {
      client.once('open', () => resolve());
      client.once('error', reject);
    });
    return { actions, entries, client };
  }

  async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<boolean> {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      if (check()) return true;
      await new Promise((r) => setTimeout(r, 20));
    }
    return check();
  }

  it('接入后写 info 日志，含账号、协议端与首次接入，且不发私聊消息', async () => {
    const { actions, entries } = await setup();
    const ok = await waitFor(() => entries.some((e) => e.message.includes('OneBot 已接入')));
    expect(ok, `未写接入日志：${JSON.stringify(entries)}`).toBe(true);
    const entry = entries.find((e) => e.message.includes('OneBot 已接入'));
    expect(entry?.level).toBe('info');
    expect(entry?.plugin).toBe('adapter-onebot');
    expect(entry?.message).toContain('3047960238');
    expect(entry?.message).toContain('紫森Senno');
    expect(entry?.message).toContain('NapCat 4.2.0');
    expect(entry?.message).toContain('本次启动后首次接入');
    expect(actions.filter((a) => a.action === 'send_private_msg')).toEqual([]);
  });

  it('断开后写 warn 日志，且不尝试发消息', async () => {
    const { actions, entries, client } = await setup();
    await waitFor(() => entries.some((e) => e.message.includes('OneBot 已接入')));
    client.close();
    const ok = await waitFor(() => entries.some((e) => e.message.includes('OneBot 连接断开')));
    expect(ok, `未写断开日志：${JSON.stringify(entries)}`).toBe(true);
    const entry = entries.find((e) => e.message.includes('OneBot 连接断开'));
    expect(entry?.level).toBe('warn');
    expect(entry?.plugin).toBe('adapter-onebot');
    expect(entry?.message).toContain('自动重连');
    expect(actions.filter((a) => a.action === 'send_private_msg')).toEqual([]);
  });
});
