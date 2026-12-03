import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from '../../src/contracts.ts';
import { spillToolOutput, resolveToolSpill } from '../../src/engine/tool-spill.ts';
import * as webchat from '../../plugins/ext-webchat/index.ts';

/**
 * ext-webchat 会话持久化：每条消息不再全量读写 sessions.json，
 * 而是按会话追加 messages/<sid>.jsonl + 元数据防抖落盘。
 * 这里用 1000 条消息锁定"写放大已消除"（旧实现每条消息 1 次读 + 1 次整文件写）。
 */
describe('ext-webchat incremental session persistence', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length) await cleanups.pop()!();
  });

  interface Harness {
    ctx: Context;
    routes: Map<string, (req: any, res?: any) => any>;
    dir: string;
    send: (sid: string, content: string | { text?: string }) => Promise<void>;
  }

  /** 伪 SSE 响应：记录 write 出来的帧，模拟 webui 扩展路由(res.writeHead/write/end)。 */
  function fakeSseRes() {
    const state = {
      status: 0, headers: {} as Record<string, unknown>, frames: [] as string[],
      writableEnded: false, destroyed: false, ended: false,
      writeHead(status: number, headers?: Record<string, unknown>) { state.status = status; state.headers = headers ?? {}; },
      write(chunk: string) { state.frames.push(String(chunk)); },
      end() { state.ended = true; state.writableEnded = true; },
      once() { /* error listener：测试里不触发 */ },
    };
    return state;
  }

  /**
   * 打开一条 /stream/:sessionId SSE：返回 fake res 与 close 触发器。
   * 关键断言点：handler 必须返回一个 pending Promise，直到客户端断开才 resolve
   * —— webui 扩展路由会在 handler 返回后兜底 sendJson（对已写头响应直接 res.end()），
   * 提前 resolve 会让 SSE 在 ready 后被立刻关闭（本次修复的根因）。
   * opts 用于模拟"断开早于挂监听"的窄窗口：连接在 handler 启动前就已 destroyed/writableEnded，
   * 或 close 在 on('close') 注册的同一栈内派发。
   */
  function openSse(
    routes: Map<string, (req: any, res?: any) => any>,
    sid: string,
    opts: { reqDestroyed?: boolean; resDestroyed?: boolean; resEnded?: boolean; closeOnAttach?: boolean } = {},
  ) {
    const handler = routes.get('GET /stream/:sessionId');
    if (!handler) throw new Error('SSE route not registered');
    const res = fakeSseRes();
    if (opts.resDestroyed) res.destroyed = true;
    if (opts.resEnded) res.writableEnded = true;
    let fireClose: (() => void) | undefined;
    const req = {
      params: { sessionId: sid },
      destroyed: Boolean(opts.reqDestroyed),
      on(event: string, fn: () => void) {
        if (event !== 'close') return;
        fireClose = fn;
        if (opts.closeOnAttach) fn();
      },
    };
    const pending = Promise.resolve(handler(req, res));
    const settled = { done: false, error: undefined as unknown };
    pending.then(() => { settled.done = true; }, (err) => { settled.done = true; settled.error = err; });
    return { res, pending, settled, close: () => { fireClose?.(); } };
  }

  const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

  async function setup(dir?: string, opts: {
    dispatch?: Context['ingress']['submit'];
    config?: Record<string, unknown>;
    pipelineConfig?: Record<string, unknown>;
    isSlashOnlyCommand?: Context['pipeline']['isSlashOnlyCommand'];
  } = {}): Promise<Harness> {
    const dataDir = dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-webchat-'));
    if (!dir) cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const ctx = new Context();
    const routes = new Map<string, (req: any, res?: any) => any>();
    let adapter:
      | {
          send(
            target: { chatType: 'private' | 'group'; targetId: string },
            content: { text?: string; images?: string[] },
          ): Promise<void>;
        }
      | undefined;
    // v2 装配缝：入站只走 ingress，平台适配器注册到 ctx.platform（v1 pipeline 适配器已删除）。
    ctx.provide('pipeline', {
      getConfig: () => ({ ...(opts.pipelineConfig ?? {}) }),
      isSlashOnlyCommand: opts.isSlashOnlyCommand ?? (() => false),
    } as never);
    ctx.provide('platform', {
      registerAdapter(a: typeof adapter) {
        adapter = a;
        return () => { adapter = undefined; };
      },
    } as never);
    ctx.provide('ingress', {
      submit: opts.dispatch ?? (async () => ({ kind: 'handled' })),
      deliver: async () => {},
    } as never);
    ctx.provide('webui', {
      registerPage() { return () => {}; },
      registerRoute(_plugin: string, method: string, sub: string, handler: (req: any, res?: any) => any) {
        const key = `${method.toUpperCase()} ${sub}`;
        routes.set(key, handler);
        return () => { if (routes.get(key) === handler) routes.delete(key); };
      },
    } as never);
    await ctx.plugin({ name: webchat.name, inject: webchat.inject.required, apply: webchat.apply }, { __dataDir: dataDir, ...(opts.config ?? {}) });
    cleanups.push(() => ctx.root.fiber.dispose());
    return {
      ctx,
      routes,
      dir: dataDir,
      send: async (sid, content) => {
        if (!adapter) throw new Error('webchat adapter not registered');
        const idx = sid.indexOf(':');
        const chatType = (idx >= 0 ? sid.slice(0, idx) : 'private') as 'private' | 'group';
        const targetId = idx >= 0 ? sid.slice(idx + 1) : sid;
        await adapter.send({ chatType, targetId }, typeof content === 'string' ? { text: content } : { ...content });
      },
    };
  }

  it('uses the prefixed outbound text and falls back to segments or forward nodes when text is absent', async () => {
    const stored: string[] = [];
    const adapter = webchat.createWebChatPlatformAdapter({
      persistReply: (_sessionId, payload) => {
        stored.push(payload.text);
        return { role: 'assistant', text: payload.text, ts: '2026-12-03T00:00:00.000Z' };
      },
      publish: () => {},
    });
    const target = {
      adapterId: 'webchat',
      endpoint: 'web:group:100' as const,
      scopeKey: 'web:group:100' as const,
      chatType: 'group' as const,
      targetId: '100',
    };

    await adapter.send(target, { text: '[Bot] First! Second!', segments: ['[Bot] First!', 'Second!'] });
    await adapter.send(target, { segments: ['segment-only'] });
    await adapter.send(target, { forwardNodes: [{ name: '合并转发', text: 'forward-only' }] });
    await adapter.send(target, { text: 'plain' });

    expect(stored).toEqual(['[Bot] First! Second!', 'segment-only', 'forward-only', 'plain']);
  });

  it('appends per session and debounces metadata instead of rewriting all sessions for every message', async () => {
    const h = await setup();
    const appendSpy = vi.spyOn(fs, 'appendFileSync');
    const writeSpy = vi.spyOn(fs, 'writeFileSync');
    const readSpy = vi.spyOn(fs, 'readFileSync');
    const started = Date.now();
    for (let i = 0; i < 1000; i++) await h.send('private:s1', `msg-${i}`);
    const elapsed = Date.now() - started;

    // 1000 条消息 = 1000 次按会话追加 + 0 次整会话读取（旧实现每条消息 1 读 + 1 整文件写）
    expect(appendSpy.mock.calls.length).toBe(1000);
    expect(readSpy.mock.calls.filter((c) => String(c[0]).includes('ext-webchat')).length).toBe(0);
    // 仅压缩时整文件重写（appendFileSync 内部走 writeFileSync 3 参重载，2 参写才是整文件重写）
    const fullRewrites = writeSpy.mock.calls.filter((c) => c.length === 2 && String(c[0]).endsWith('.jsonl'));
    expect(fullRewrites.length).toBeLessThanOrEqual(20);
    expect(elapsed).toBeLessThan(3000);

    const first = h.routes.get('GET /sessions')!({}, {});
    expect(first.sessions).toHaveLength(1);
    expect(first.sessions[0].messages).toHaveLength(100);
    expect(first.sessions[0].messages[99].text).toBe('msg-999');

    // 新会话只追加自己的行，不重写其它会话
    const appendBefore = appendSpy.mock.calls.length;
    const writeBefore = writeSpy.mock.calls.length;
    await h.send('group:g2', 'other');
    expect(appendSpy.mock.calls.length).toBe(appendBefore + 1);
    expect(writeSpy.mock.calls.length - writeBefore).toBeLessThanOrEqual(2);
    expect(h.routes.get('GET /sessions')!({}, {}).sessions).toHaveLength(2);

    // 重启后从 JSONL 恢复最近 100 条（防止"只写内存不回放"）
    await h.ctx.root.fiber.dispose();
    const restarted = await setup(h.dir);
    const after = restarted.routes.get('GET /sessions')!({}, {});
    expect(after.sessions).toHaveLength(2);
    const s1 = after.sessions.find((s: any) => s.id === 'private:s1');
    expect(s1.messages).toHaveLength(100);
    expect(s1.messages[0].text).toBe('msg-900');
    expect(s1.messages[99].text).toBe('msg-999');
  });

  it('migrates legacy sessions.json with embedded messages once and deletes sessions without unlink', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-webchat-legacy-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const pluginDir = path.join(dir, 'plugin-data', 'ext-webchat');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'sessions.json'), JSON.stringify([{
      id: 'private:legacy', chatType: 'private', title: 'private:legacy', updatedAt: '2026-01-01T00:00:00.000Z',
      messages: [
        { role: 'user', text: '旧消息 1', ts: '2026-01-01T00:00:00.000Z' },
        { role: 'assistant', text: '旧消息 2', ts: '2026-01-01T00:00:01.000Z' },
      ],
    }]), 'utf8');

    const h = await setup(dir);
    const list = h.routes.get('GET /sessions')!({}, {});
    expect(list.sessions).toHaveLength(1);
    expect(list.sessions[0].messages.map((m: any) => m.text)).toEqual(['旧消息 1', '旧消息 2']);
    // 迁移后元数据文件不再内嵌 messages，消息落到 per-session JSONL
    const meta = JSON.parse(fs.readFileSync(path.join(pluginDir, 'sessions.json'), 'utf8'));
    expect(meta[0].messages).toBeUndefined();
    const jsonl = path.join(pluginDir, 'messages', `${Buffer.from('private:legacy').toString('base64url')}.jsonl`);
    expect(fs.readFileSync(jsonl, 'utf8').trim().split('\n')).toHaveLength(2);

    h.routes.get('DELETE /sessions/:id')!({ params: { id: 'private:legacy' } }, {});
    expect(h.routes.get('GET /sessions')!({}, {}).sessions).toHaveLength(0);
    expect(fs.readFileSync(jsonl, 'utf8')).toBe('');
  });

  it('dispose 时 flush 500ms 防抖的元数据：没等到定时器也不丢会话', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-webchat-flush-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const h = await setup(dir);
    await h.send('private:flush', '还没到 500ms 就卸载');
    await h.ctx.root.fiber.dispose(); // 防抖定时器尚未触发
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'plugin-data', 'ext-webchat', 'sessions.json'), 'utf8'));
    expect(meta).toHaveLength(1);
    expect(meta[0]).toMatchObject({ id: 'private:flush', chatType: 'private' });
  });

  it('超长 sessionId 退化为 sha256 文件名，重启后仍按同一派生键回放（不再 ENAMETOOLONG 静默丢盘）', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-webchat-longsid-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const longSid = `private:${'x'.repeat(400)}`; // base64url 后 > 255 字节文件名上限
    const h = await setup(dir);
    await h.send(longSid, '超长会话');
    const files = fs.readdirSync(path.join(dir, 'plugin-data', 'ext-webchat', 'messages'));
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^sha256-[0-9a-f]{64}\.jsonl$/);
    await h.ctx.root.fiber.dispose();
    const restarted = await setup(dir);
    const sessions = restarted.routes.get('GET /sessions')!({}, {}).sessions;
    expect(sessions).toHaveLength(1);
    expect(sessions[0].id).toBe(longSid);
    expect(sessions[0].messages.map((m: any) => m.text)).toContain('超长会话');
  });

  it('GET /sessions 最多返回 100 个会话（按更新时间倒序，防大响应），并支持 limit/offset 分页提示', async () => {
    const h = await setup();
    for (let i = 0; i < 120; i++) {
      await h.send(`private:s${i}`, `hi-${i}`);
      await new Promise((resolve) => setTimeout(resolve, 2)); // 保证 updatedAt 可区分
    }
    const list = h.routes.get('GET /sessions')!({}, {});
    expect(list.sessions).toHaveLength(100);
    expect(new Set(list.sessions.map((s: any) => s.id)).size).toBe(100);
    expect(list.sessions[0].id).toBe('private:s119');
    expect(list.sessions.some((s: any) => s.id === 'private:s0')).toBe(false);
    // 无参调用保持旧行为（最多 100 个会话），但明确告知截断与总数，客户端可继续翻页
    expect(list.total).toBe(120);
    expect(list.limit).toBe(100);
    expect(list.offset).toBe(0);
    expect(list.truncated).toBe(true);

    const second = h.routes.get('GET /sessions')!({ query: { limit: 20, offset: 100 } }, {});
    expect(second.sessions).toHaveLength(20);
    expect(second.sessions.some((s: any) => s.id === 'private:s0')).toBe(true);
    expect(second.truncated).toBe(false);
    // limit 超过上限或非法值一律钳制/回退，避免一次响应无限膨胀
    expect(h.routes.get('GET /sessions')!({ query: { limit: 1000 } }, {}).limit).toBe(100);
    expect(h.routes.get('GET /sessions')!({ query: { limit: 'bad', offset: '-1' } }, {}).limit).toBe(100);
  });

  it('SSE /stream 保持 pending 直到客户端断开：不再被 webui 路由兜底 sendJson 立刻 res.end()', async () => {
    const h = await setup();
    const sse = openSse(h.routes, 'private:sse-pending');
    expect(sse.res.status).toBe(200);
    expect(String(sse.res.headers['Content-Type'])).toContain('text/event-stream');
    expect(sse.res.frames[0]).toContain('event: ready');
    // handler 不能立刻 resolve：否则调用方会在 ready 帧之后马上结束响应。
    await flush();
    expect(sse.settled.done).toBe(false);
    // 客户端断开后 handler 收尾：结束响应、清理订阅。
    sse.close();
    await sse.pending;
    await flush();
    expect(sse.settled.done).toBe(true);
    expect(sse.res.ended).toBe(true);
  });

  it('SSE 窄窗口：连接在挂监听前已断开时立即收尾，不再留下永远 pending 的 handler', async () => {
    const h = await setup();
    const cases = [
      { label: 'req 已 destroyed', opts: { reqDestroyed: true } },
      { label: 'res 已 destroyed', opts: { resDestroyed: true } },
      { label: 'res 已 writableEnded', opts: { resEnded: true } },
      { label: 'close 在挂监听时已派发', opts: { closeOnAttach: true } },
    ];
    for (const [i, c] of cases.entries()) {
      const sse = openSse(h.routes, `private:sse-race-${i}`, c.opts);
      // 旧实现会永远 pending（无 close 事件可等），此处必须在 flush 窗口内收尾。
      const outcome = await Promise.race([sse.pending.then(() => 'done' as const), flush().then(() => 'pending' as const)]);
      expect(outcome, c.label).toBe('done');
      expect(sse.res.frames, c.label).toHaveLength(0); // 已断开的连接不再写 ready 帧
    }
    // 收尾后 Set 已清空：后续推送同一会话不写死连接、也不抛错
    await expect(h.send('private:sse-race-0', 'after close')).resolves.toBeUndefined();
  });

  it('SSE 心跳检测到对端已消失（destroyed）时自清理并结束 pending，不等 close 事件', async () => {
    const h = await setup();
    vi.useFakeTimers();
    try {
      const sse = openSse(h.routes, 'private:sse-heartbeat');
      expect(sse.settled.done).toBe(false);
      sse.res.destroyed = true; // 模拟 socket 已销毁但 close/error 事件漏派发
      await vi.advanceTimersByTimeAsync(15_000);
      expect(sse.settled.done).toBe(true);
      expect(sse.res.ended).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('adapter/流式事件推送到同一会话的全部 SSE 客户端，并剔除已关闭的客户端', async () => {
    const h = await setup();
    const first = openSse(h.routes, 'private:sse-push');
    const second = openSse(h.routes, 'private:sse-push');
    const closed = openSse(h.routes, 'private:sse-push');
    const closedFrames = closed.res.frames.length; // ready 握手帧之后不再写入
    closed.res.writableEnded = true; // 模拟客户端已断开但 close 事件还没派发
    await flush();

    await h.send('private:sse-push', '流式回复');
    for (const sse of [first, second]) {
      const frames = sse.res.frames.join('');
      expect(frames).toContain('event: reply');
      expect(frames).toContain('流式回复');
    }
    expect(closed.res.frames.length).toBe(closedFrames); // 死连接不写入新帧

    // 断开后 pending handler 正常收尾（不残留定时器/监听器）
    first.close(); second.close();
    await Promise.all([first.pending, second.pending]);
  });

  it('pushSse 隔离单个客户端写异常：健康客户端照常收帧，坏连接被剔除且后续推送不再重试', async () => {
    const h = await setup();
    const healthy = openSse(h.routes, 'private:sse-bad');
    const broken = openSse(h.routes, 'private:sse-bad');
    let brokenWrites = 0;
    broken.res.write = () => { brokenWrites += 1; throw new Error('EPIPE'); }; // 病态客户端：write 同步抛错
    await expect(h.send('private:sse-bad', '仍然要送达')).resolves.toBeUndefined();
    expect(healthy.res.frames.join('')).toContain('仍然要送达');
    expect(brokenWrites).toBe(1);
    // 第二次推送不再尝试写坏连接（旧实现会让该异常冒泡打断本轮回复/路由）
    await h.send('private:sse-bad', '第二次');
    expect(healthy.res.frames.join('')).toContain('第二次');
    expect(brokenWrites).toBe(1);
    broken.close(); healthy.close(); // close 延迟派发时收尾仍幂等
    await Promise.all([broken.pending, healthy.pending]);
    await expect(h.send('private:sse-bad', '空 Set 清理后仍可安全推送')).resolves.toBeUndefined();
  });

  it('aborts the current turn and broadcasts one terminal event to every session client', async () => {
    let signal: AbortSignal | undefined;
    let release = () => {};
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const h = await setup(undefined, { dispatch: async (event, currentSignal) => {
      signal = currentSignal;
      await pending;
      event.onProgress?.({ kind: 'delta', text: 'late delta' });
      await event.reply('late reply');
      throw new Error('aborted upstream');
    } });
    const sessionId = 'private:abort';
    const first = openSse(h.routes, sessionId);
    const second = openSse(h.routes, sessionId);
    const other = openSse(h.routes, 'private:other');
    const sending = h.routes.get('POST /send')!({ body: { sessionId, text: 'hello' } });
    await vi.waitFor(() => expect(signal).toBeDefined());
    const abort = h.routes.get('POST /sessions/:id/abort')!;
    expect(abort({ params: { id: sessionId } })).toEqual({ ok: true, aborted: true });
    expect(signal!.aborted).toBe(true);
    expect(abort({ params: { id: sessionId } })).toEqual({ ok: true, aborted: false });
    release();
    expect(await sending).toMatchObject({ ok: false, error: '本轮已中止。', replies: [] });
    for (const client of [first, second]) {
      const terminal = client.res.frames.filter((frame) => frame.startsWith('event: done'));
      expect(terminal).toEqual([`event: done\ndata: ${JSON.stringify({ sessionId, aborted: true })}\n\n`]);
      expect(client.res.frames.join('')).not.toContain('late');
      expect(client.res.frames.join('')).not.toContain('event: failed');
    }
    expect(other.res.frames.join('')).not.toContain('event: done');
    for (const client of [first, second, other]) client.close();
    await Promise.all([first.pending, second.pending, other.pending]);
  });

  it('returns aborted false without an active turn and cleans up completed turns', async () => {
    const h = await setup();
    const sessionId = 'private:idle';
    const abort = () => h.routes.get('POST /sessions/:id/abort')!({ params: { id: sessionId } });
    expect(abort()).toEqual({ ok: true, aborted: false });
    await h.routes.get('POST /send')!({ body: { sessionId, text: 'hello' } });
    expect(abort()).toEqual({ ok: true, aborted: false });
  });

  it('keeps the original active turn abortable and its SSE stream open after a control reply', async () => {
    let signal: AbortSignal | undefined;
    const h = await setup(undefined, {
      isSlashOnlyCommand: (text) => text.startsWith('/approve '),
      dispatch: async (event, currentSignal, options) => {
        if (options?.controlOnly) {
          expect(currentSignal).not.toBe(signal);
          expect(event.humanInput).toBe(true);
          await event.reply('已批准');
          return { kind: 'handled' };
        }
        signal = currentSignal;
        await new Promise<void>((resolve) => { signal?.addEventListener('abort', () => resolve(), { once: true }); });
        return { kind: 'handled' };
      },
    });
    const sessionId = 'private:concurrent-control';
    const stream = openSse(h.routes, sessionId);
    const send = (text: string) => h.routes.get('POST /send')!({ body: { sessionId, text } });
    const first = send('hold this turn');
    try {
      await vi.waitFor(() => expect(signal).toBeDefined());
      expect(await send('/approve apr-123456 request-only reason')).toMatchObject({ ok: true });
      expect(stream.res.frames.filter((frame) => frame.startsWith('event: done'))).toHaveLength(0);
      expect(stream.res.frames.join('')).not.toContain('request-only reason');
      const abort = h.routes.get('POST /sessions/:id/abort')!;
      expect(abort({ params: { id: sessionId } })).toEqual({ ok: true, aborted: true });
      expect(signal?.aborted).toBe(true);
      expect(await first).toMatchObject({ ok: false, error: '本轮已中止。' });
      expect(stream.res.frames.filter((frame) => frame.startsWith('event: done'))).toHaveLength(1);
    } finally {
      stream.close();
      await stream.pending;
    }
  });

  it('keeps later turns abortable after an older aborted turn settles', async () => {
    const signals: AbortSignal[] = [];
    const releases: Array<() => void> = [];
    const h = await setup(undefined, { dispatch: async (_event, signal) => {
      signals.push(signal!);
      await new Promise<void>((resolve) => { releases.push(resolve); });
      return { kind: 'handled' };
    } });
    const sessionId = 'private:next';
    const send = () => h.routes.get('POST /send')!({ body: { sessionId, text: 'hello' } });
    const abort = () => h.routes.get('POST /sessions/:id/abort')!({ params: { id: sessionId } });
    const first = send();
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    expect(await send()).toMatchObject({ ok: false });
    expect(signals).toHaveLength(1);
    expect(abort().aborted).toBe(true);
    const second = send();
    await vi.waitFor(() => expect(signals).toHaveLength(2));
    releases[0]();
    await first;
    expect(signals[1].aborted).toBe(false);
    expect(abort().aborted).toBe(true);
    expect(signals[1].aborted).toBe(true);
    releases[1]();
    await second;
  });

  it.each(['delete', 'dispose'] as const)('aborts in-flight turns on session %s', async (action) => {
    let signal: AbortSignal | undefined;
    let release = () => {};
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const h = await setup(undefined, { dispatch: async (event, currentSignal) => {
      signal = currentSignal;
      await pending;
      await event.reply('late reply');
      return { kind: 'handled' };
    } });
    const sessionId = 'private:cleanup';
    const sending = h.routes.get('POST /send')!({ body: { sessionId, text: 'hello' } });
    await vi.waitFor(() => expect(signal).toBeDefined());
    if (action === 'delete') h.routes.get('DELETE /sessions/:id')!({ params: { id: sessionId } });
    else await h.ctx.root.fiber.dispose();
    expect(signal!.aborted).toBe(true);
    release();
    expect(await sending).toMatchObject({ ok: false, replies: [] });
    if (action === 'delete') {
      const result = h.routes.get('GET /sessions')!({ query: {} });
      expect(result.sessions).toHaveLength(0);
    }
  });

  it('POST /send 把 reply 推成 SSE reply 事件；dispatch 抛错时推 failed（而非被 ext-bridge 吞掉的 error）', async () => {
    let dispatchMode: 'reply' | 'throw' = 'reply';
    const h = await setup(undefined, {
      dispatch: async (event: any) => {
        if (dispatchMode === 'throw') throw new Error('mock upstream exploded');
        await event.reply('hello reply');
        await event.reply({ text: 'second', images: ['data:image/png;base64,AA=='] });
        return { kind: 'handled' };
      },
    });
    const sse = openSse(h.routes, 'private:send-route');
    await flush();

    const sendRoute = h.routes.get('POST /send')!;
    const ok = await sendRoute({ body: { sessionId: 'private:send-route', chatType: 'private', text: 'hi' } }, {});
    expect(ok.ok).toBe(true);
    expect(ok.replies).toHaveLength(2);
    const frames = sse.res.frames.join('');
    expect(frames).toContain('event: reply');
    expect(frames).toContain('hello reply');
    expect(frames).toContain('event: done');
    expect(frames).toContain('"replyCount":2');

    // dispatch 抛错：事件名必须是 failed —— ext-bridge 把名为 error 的 SSE 事件当成
    // 传输层错误（走 onError 且丢掉 data），页面读不到可读的失败原因。
    dispatchMode = 'throw';
    sse.res.frames.length = 0;
    const failed = await sendRoute({ body: { sessionId: 'private:send-route', chatType: 'private', text: 'boom' } }, {});
    expect(failed.ok).toBe(false);
    expect(failed.error).toBe('本轮执行失败，请稍后重试。');
    const errFrames = sse.res.frames.join('');
    expect(errFrames).toContain('event: failed');
    expect(errFrames).toContain(failed.error);
    expect(errFrames).not.toContain('mock upstream exploded');
    expect(errFrames).not.toContain('event: done');
    expect(errFrames).not.toContain('event: error\ndata:');

    sse.close();
    await sse.pending;
  });

  it.each([
    { label: 'ingress rejection', receipt: { kind: 'rejected', reason: 'internal-detail' }, error: '消息未被接收，请稍后重试。' },
    { label: 'actor failure', receipt: { kind: 'turn', result: { ids: [], status: 'failed', error: 'internal-detail', startedAt: 0, finishedAt: 1 } }, error: '本轮执行失败，请稍后重试。' },
    { label: 'turn failure after actor completion', receipt: { kind: 'turn', result: { ids: [], status: 'completed', outcome: 'failed', error: 'internal-detail', startedAt: 0, finishedAt: 1 } }, error: '本轮执行失败，请稍后重试。' },
    { label: 'aborted actor', receipt: { kind: 'turn', result: { ids: [], status: 'aborted', startedAt: 0, finishedAt: 1 } }, error: '本轮已中止。' },
    { label: 'aborted turn after actor completion', receipt: { kind: 'turn', result: { ids: [], status: 'completed', outcome: 'aborted', startedAt: 0, finishedAt: 1 } }, error: '本轮已中止。' },
    { label: 'handled command', receipt: { kind: 'handled' } },
    { label: 'observed message', receipt: { kind: 'turn', result: { ids: [], status: 'completed', outcome: 'observed', startedAt: 0, finishedAt: 1 } } },
    { label: 'committed silent turn', receipt: { kind: 'turn', result: { ids: [], status: 'completed', outcome: 'committed', startedAt: 0, finishedAt: 1 } } },
    { label: 'steer consumed without turn outcome', receipt: { kind: 'turn', result: { ids: [], status: 'completed', startedAt: 0, finishedAt: 1 } } },
    { label: 'blocked turn with user notice', receipt: { kind: 'turn', result: { ids: [], status: 'completed', outcome: 'blocked', startedAt: 0, finishedAt: 1 } } },
  ] satisfies Array<{ label: string; receipt: Awaited<ReturnType<Context['ingress']['submit']>>; error?: string }>)('reflects $label in JSON, SSE, and history', async ({ receipt, error }) => {
    const sessionId = 'private:receipt-check';
    const saveReply = receipt.kind === 'turn' && (receipt.result.outcome === 'blocked' || receipt.result.outcome === 'failed');
    const h = await setup(undefined, { dispatch: async (event) => {
      if (saveReply) await event.reply('已保存的通知');
      return receipt;
    } });
    const sse = openSse(h.routes, sessionId);
    const post = await h.routes.get('POST /send')!({ body: { sessionId, text: 'hi' } }, {});
    sse.close();
    await sse.pending;
    expect(post).toMatchObject({ ok: error === undefined, sessionId, message: { role: 'user', text: 'hi' } });
    expect(post.error).toBe(error);
    expect(post.replies).toHaveLength(saveReply ? 1 : 0);
    const frames = sse.res.frames.map((frame) => {
      const [event, data] = frame.trim().split('\n');
      return { event: event!.slice('event: '.length), data: JSON.parse(data!.slice('data: '.length)) };
    });
    const saved = [post.message, ...post.replies];
    expect(frames.filter(({ event }) => event === 'message_saved').map(({ data }) => data.message)).toEqual(saved);
    expect(frames.filter(({ event }) => event === 'done' || event === 'failed')).toEqual([
      error ? { event: 'failed', data: { sessionId, message: error } }
        : { event: 'done', data: { sessionId, replyCount: post.replies.length } },
    ]);
    expect(JSON.stringify(post)).not.toContain('internal-detail');
    expect(h.routes.get('GET /sessions')!({}, {}).sessions[0].messages).toEqual(saved);
  });

  it('P4.2: 主动消息先落盘 atomId，再推 reply/message_saved；产物 deliverable 先于终态 reply', async () => {
    const h = await setup(undefined, {
      dispatch: async (event: any) => {
        await event.reply({
          text: '带产物的回复',
          deliverables: [{ path: 'out/report.md', kind: 'markdown', title: '报告' }],
        });
        return { kind: 'handled' };
      },
    });
    const sse = openSse(h.routes, 'private:artifact');
    await flush();

    // 平台适配器 send()：先 JSONL，再 SSE reply/message_saved。
    await h.send('private:artifact', '主动消息也要离线可见');
    const jsonlPath = path.join(
      h.dir,
      'plugin-data',
      'ext-webchat',
      'messages',
      `${Buffer.from('private:artifact').toString('base64url')}.jsonl`,
    );
    const stored = fs.readFileSync(jsonlPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    const proactive = stored.find((row) => row.text === '主动消息也要离线可见');
    expect(proactive?.atomId).toEqual(expect.any(String));
    let frames = sse.res.frames.join('');
    expect(frames.indexOf('event: reply')).toBeGreaterThanOrEqual(0);
    expect(frames.indexOf('event: message_saved')).toBeGreaterThan(frames.indexOf('event: reply'));

    sse.res.frames.length = 0;
    const sendRoute = h.routes.get('POST /send')!;
    const ok = await sendRoute({ body: { sessionId: 'private:artifact', chatType: 'private', text: '生成本轮产物' } }, {});
    expect(ok.ok).toBe(true);
    frames = sse.res.frames.join('');
    expect(frames.indexOf('event: deliverable')).toBeGreaterThanOrEqual(0);
    expect(frames.indexOf('event: deliverable')).toBeLessThan(frames.indexOf('event: reply'));
    expect(frames.indexOf('event: reply')).toBeLessThan(frames.lastIndexOf('event: message_saved'));

    const persisted = fs.readFileSync(jsonlPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    const artifactReply = persisted.find((row) => row.text === '带产物的回复');
    expect(artifactReply?.atomId).toEqual(expect.any(String));
    expect(artifactReply?.deliverables).toHaveLength(1);

    sse.close();
    await sse.pending;
  });

  it('元数据落盘失败时不丢消息：先 append/进内存，再防抖写 sessions.json（旧实现失败即整条丢失）', async () => {
    const h = await setup();
    const original = fs.writeFileSync;
    // writeJsonAtomic 先写 .sessions.json.tmp.* 再 rename；只拦元数据文件，JSONL 追加走原实现。
    const spy = vi.spyOn(fs, 'writeFileSync').mockImplementation(((file: any, data: any, ...rest: any[]) => {
      if (String(file).includes('sessions.json')) throw new Error('ENOSPC: no space left on device');
      return (original as any)(file, data, ...rest);
    }) as any);
    try {
      await h.send('private:meta-fail', '元数据写失败也不能丢这条消息');
      await new Promise((resolve) => setTimeout(resolve, 600)); // 等防抖定时器尝试落盘并失败
      const list = h.routes.get('GET /sessions')!({}, {});
      expect(list.sessions.some((s: any) => s.id === 'private:meta-fail')).toBe(true);
      expect(list.sessions[0].messages.map((m: any) => m.text)).toContain('元数据写失败也不能丢这条消息');
      // JSONL 里也已落盘，消息不因元数据失败而丢
      const jsonl = path.join(h.dir, 'plugin-data', 'ext-webchat', 'messages', `${Buffer.from('private:meta-fail').toString('base64url')}.jsonl`);
      expect(fs.readFileSync(jsonl, 'utf8')).toContain('元数据写失败也不能丢这条消息');
    } finally {
      spy.mockRestore();
    }
  });
  it('validates uploaded image/audio data URLs, forwards bytes to the event, and honors writeMemory', async () => {
    let captured: any;
    const h = await setup(undefined, { dispatch: async (event) => {
      captured = event;
      return { kind: 'handled' };
    } });
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString('base64');
    const wav = Buffer.from('RIFFxxxxWAVE').toString('base64');
    const res = await h.routes.get('POST /send')!({
      body: {
        sessionId: 'group:media', chatType: 'group', groupId: 'media', isAtBot: false,
        writeMemory: true, text: '看图听语音',
        images: [`data:image/png;base64,${png}`],
        audios: [`data:audio/wav;base64,${wav}`],
      },
    }, {});
    expect(res.ok).toBe(true);
    expect(captured.images[0].mime).toBe('image/png');
    expect(captured.images[0].data).toBeInstanceOf(Uint8Array);
    expect(captured.audios[0].mime).toBe('audio/wav');
    expect(captured.skipMemory).toBe(false);
    expect(captured.isAtBot).toBe(false);

    const listed = h.routes.get('GET /sessions')!({}, {});
    const session = listed.sessions.find((item: any) => item.id === 'group:media');
    expect(session.messages[0].images[0]).toContain('data:image/png');
    expect(session.messages[0].audios[0]).toContain('data:audio/wav');

    const tooBig = Buffer.alloc(10 * 1024 * 1024 + 1).toString('base64');
    const rejected = await h.routes.get('POST /send')!({
      body: { sessionId: 'group:media', chatType: 'group', text: 'x', images: [`data:image/png;base64,${tooBig}`] },
    }, {});
    expect(rejected.ok).toBe(false);
    expect(rejected.error).toContain('3MB');

    const localPath = await h.routes.get('POST /send')!({
      body: { sessionId: 'group:media', chatType: 'group', text: 'x', images: ['file:///etc/passwd'] },
    }, {});
    expect(localPath.ok).toBe(false);
  });

  it('returns the same saved adapter reply through SSE, POST, and refreshed history', async () => {
    const h = await setup(undefined, { pipelineConfig: { displayReasoningText: true }, dispatch: async (event) => {
      event.onProgress?.({ kind: 'reasoning', text: 'step 1. ' });
      event.onProgress?.({ kind: 'reasoning', text: 'step 2.' });
      const req = {
        event: { ...event },
        decision: { decidedBy: {} },
        contextSlots: {}, tools: [{ name: 'weather_query' }], history: [],
      };
      const meta = {
        usage: { promptTokens: 1000, cachedTokens: 700, completionTokens: 80 },
        timings: { compileMs: 12, reasonMs: 340, totalMs: 360 },
      };
      const reply = { text: 'reply with telemetry' };
      const [attach] = h.ctx.events.dispatch('serial', ['bot/after-llm', req, reply, meta]);
      const annotated = await attach!(req, reply, meta) as typeof reply;
      await h.send(event.sessionId, 'unrelated proactive delivery');
      await h.send(event.sessionId, annotated);
      return { kind: 'handled' };
    } });
    const sessionId = 'private:telemetry';
    const sse = openSse(h.routes, sessionId);
    const post = await h.routes.get('POST /send')!({ body: { sessionId, text: 'hi' } }, {});
    sse.close();
    await sse.pending;
    const saved = sse.res.frames.filter((frame) => frame.startsWith('event: message_saved\n'))
      .map((frame) => JSON.parse(frame.split('\n')[1]!.slice('data: '.length)).message);
    expect(saved[0]).toEqual(post.message);
    expect(saved[1].reasoning).toBeUndefined();
    expect(saved[2]).toEqual(post.replies[0]);
    expect(post.replies).toHaveLength(1);
    expect(post.replies[0].reasoning).toBe('step 1. step 2.');
    expect(post.replies[0].telemetry).toMatchObject({
      compileMs: 12, reasonMs: 340, totalMs: 360, promptTokens: 1000,
      cachedTokens: 700, completionTokens: 80, cacheHitRate: 0.7,
    });
    expect(post.replies[0].telemetry.tools).toContain('weather_query');
    await h.ctx.root.fiber.dispose();
    const fresh = await setup(h.dir, { pipelineConfig: { displayReasoningText: true } });
    const listed = fresh.routes.get('GET /sessions')!({}, {});
    expect(listed.sessions.find((item: any) => item.id === sessionId).messages).toEqual(saved);
  });

  it('suppresses reasoning and tool progress in both SSE and persisted history when disabled', async () => {
    const h = await setup(undefined, {
      pipelineConfig: { displayReasoningText: false, showToolUseStatus: false },
      dispatch: async (event) => {
        event.onProgress?.({ kind: 'reasoning', text: '不应下发的思考' });
        event.onProgress?.({ kind: 'tool_start', tool: 'workspace_exec' });
        event.onProgress?.({ kind: 'tool_end', tool: 'workspace_exec', text: '完成' });
        await event.reply('最终回复');
        return { kind: 'handled' };
      },
    });
    const sessionId = 'private:hidden-progress';
    const sse = openSse(h.routes, sessionId);
    const post = await h.routes.get('POST /send')!({ body: { sessionId, text: 'hi' } }, {});
    sse.close();
    await sse.pending;

    expect(post.ok).toBe(true);
    expect(post.replies).toHaveLength(1);
    expect(post.replies[0].reasoning).toBeUndefined();
    const frames = sse.res.frames.join('');
    expect(frames).toContain('event: reply');
    expect(frames).not.toContain('event: reasoning');
    expect(frames).not.toContain('event: tool_start');
    expect(frames).not.toContain('event: tool_end');
    expect(frames).not.toContain('不应下发的思考');
    expect(h.routes.get('GET /sessions')!({}, {}).sessions[0].messages)
      .toContainEqual(expect.objectContaining({ role: 'user', text: 'hi' }));
    expect(h.routes.get('GET /sessions')!({}, {}).sessions[0].messages)
      .toContainEqual(expect.objectContaining({ role: 'assistant', text: '最终回复' }));
  });

  it('hides previously persisted reasoning after display is disabled', async () => {
    const h = await setup(undefined, {
      pipelineConfig: { displayReasoningText: true },
      dispatch: async (event) => {
        event.onProgress?.({ kind: 'reasoning', text: '旧思考' });
        await event.reply('旧回复');
        return { kind: 'handled' };
      },
    });
    const sessionId = 'private:legacy-reasoning';
    await h.routes.get('POST /send')!({ body: { sessionId, text: 'hi' } }, {});
    const visible = h.routes.get('GET /sessions')!({}, {}).sessions
      .find((session: any) => session.id === sessionId);
    expect(visible.messages.find((message: any) => message.role === 'assistant')?.reasoning).toBe('旧思考');

    await h.ctx.root.fiber.dispose();
    const hidden = await setup(h.dir, { pipelineConfig: { displayReasoningText: false } });
    const afterRestart = hidden.routes.get('GET /sessions')!({}, {}).sessions
      .find((session: any) => session.id === sessionId);
    expect(afterRestart.messages.find((message: any) => message.role === 'assistant')?.reasoning).toBeUndefined();
  });

  it('only publishes a saved message after its storage append succeeds', async () => {
    const h = await setup();
    const sessionId = 'private:append-failure';
    const sse = openSse(h.routes, sessionId);
    vi.spyOn(fs, 'appendFileSync').mockImplementationOnce(() => { throw new Error('storage unavailable'); });
    const post = await h.routes.get('POST /send')!({ body: { sessionId, text: 'hi' } }, {});
    expect(post.ok).toBe(false);
    expect(sse.res.frames.join('')).not.toContain('event: message_saved');
    sse.close();
    await sse.pending;
  });

  it('v2.1.6: 超过 50 个活跃会话后仍能从磁盘回读旧会话', async () => {
    const h = await setup();
    for (let i = 0; i < 55; i++) await h.send(`private:cap-${i}`, `m-${i}`);
    const listed = await h.routes.get('GET /sessions')!({ query: { limit: 100 } }, {});
    expect((listed as { total: number }).total).toBe(55);
    const oldest = (listed as { sessions: Array<{ id: string; messages: unknown[] }> }).sessions
      .find((item) => item.id === 'private:cap-0');
    expect(oldest?.messages).toHaveLength(1);
  });

  it('v2.1.6: allowObserveMemory=false 强制 skipMemory，writeMemory 不能绕过', async () => {
    let captured: any;
    const h = await setup(undefined, {
      config: { allowObserveMemory: false },
      dispatch: async (event) => {
        captured = event;
        return { kind: 'handled' };
      },
    });
    const res = await h.routes.get('POST /send')!({
      body: { sessionId: 'private:locked', chatType: 'private', text: '不应写记忆', writeMemory: true },
    }, {});
    expect((res as { ok: boolean }).ok).toBe(true);
    expect(captured?.skipMemory).toBe(true);
  });

  it('v2.1.6: 拒绝私网/环回 HTTP 媒体 URL 并保留明确错误', async () => {
    const h = await setup();
    const res = await h.routes.get('POST /send')!({
      body: {
        sessionId: 'private:ssrf', chatType: 'private', text: 'x',
        images: ['http://127.0.0.1/private.png'],
      },
    }, {});
    expect((res as { ok: boolean }).ok).toBe(false);
    expect(String((res as { error: string }).error)).toContain('私网');
  });

  it.each([
    'http://[::1]/loopback.png',
    'http://[fe80::1]/link-local.png',
    'http://[64:ff9b::a00:1]/nat64.png',
    'http://[fe80::1%25eth0]/zone.png',
  ])('v2.1.6: 拒绝 IPv6 私网媒体 URL %s', async (url) => {
    const h = await setup();
    const res = await h.routes.get('POST /send')!({
      body: { sessionId: 'private:ssrf-v6', chatType: 'private', text: 'x', images: [url] },
    }, {});
    expect((res as { ok: boolean }).ok).toBe(false);
    expect(String((res as { error: string }).error)).toMatch(/私网|上传格式|不合法/);
  });

  it('v2.1.6: PATCH /sessions/:id 重命名并持久化标题', async () => {
    const h = await setup();
    await h.send('private:rename-me', 'hello');
    const patched = await h.routes.get('PATCH /sessions/:id')!({
      params: { id: 'private:rename-me' }, body: { title: '部署排障' },
    }, {});
    expect((patched as { ok: boolean }).ok).toBe(true);
    const listed = await h.routes.get('GET /sessions')!({ query: { q: '部署排障' } }, {});
    expect((listed as { sessions: Array<{ id: string; title: string }> }).sessions[0]).toMatchObject({
      id: 'private:rename-me', title: '部署排障',
    });
  });

  it('serves workspace files only inside the caller session workspace (traversal & cross-session rejected)', async () => {
    const h = await setup();
    const scopeKey = 'web:private:s1';
    const scopeHash = crypto.createHash('sha256').update(scopeKey).digest('hex').slice(0, 16);
    const wsDir = path.join(h.dir, 'workspaces', scopeHash);
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'note.md'), '# 会话笔记', 'utf8');
    const outsideFile = path.join(h.dir, 'secret.txt');
    fs.writeFileSync(outsideFile, 'HOST SECRET', 'utf8');

    const makeRes = () => {
      const state = {
        status: 0,
        headers: {} as Record<string, unknown>,
        chunks: [] as Buffer[],
        writeHead(status: number, headers?: Record<string, unknown>) { state.status = status; state.headers = headers ?? {}; },
        end(chunk?: Buffer) { if (chunk) state.chunks.push(Buffer.from(chunk)); },
        once() { /* no-op */ },
      };
      return state;
    };
    const handler = h.routes.get('GET /file');
    expect(handler).toBeTruthy();

    const ok = makeRes();
    handler!({ query: { sessionId: 'private:s1', path: 'note.md' } }, ok);
    expect(ok.status).toBe(200);
    expect(ok.headers['Content-Disposition']).toContain("filename*=UTF-8''note.md");
    expect(Buffer.concat(ok.chunks).toString('utf8')).toBe('# 会话笔记');

    // 绝对路径越出工作区 / 跨会话 / ../ 穿越 / 非法 sessionId 全部 404 或 400。
    const outside = makeRes();
    handler!({ query: { sessionId: 'private:s1', path: outsideFile } }, outside);
    expect(outside.status).toBe(404);
    const traversal = makeRes();
    handler!({ query: { sessionId: 'private:s1', path: '../../secret.txt' } }, traversal);
    expect(traversal.status).toBe(404);
    const crossSession = makeRes();
    handler!({ query: { sessionId: 'private:s2', path: 'note.md' } }, crossSession);
    expect(crossSession.status).toBe(404);
    const badSession = makeRes();
    handler!({ query: { sessionId: '../etc', path: 'note.md' } }, badSession);
    expect(badSession.status).toBe(400);
  });
  it('downloads a published tool spill within its WebChat scope', async () => {
    const sessionId = 'private:spill';
    const h = await setup(undefined, { dispatch: async (event) => {
      const inline = spillToolOutput('complete tool output', {
        dataDir: h.dir, scopeKey: `web:${sessionId}`, turnId: event.messageId!, callId: 'tool', maxChars: 3,
      });
      const hint = inline.match(/data\/cache\/tool-spill\/[\w.-]+\.txt/)![0];
      const file = resolveToolSpill(h.dir, hint, `web:${sessionId}`)!;
      const unpublished = fakeSseRes();
      h.routes.get('GET /file')!({ query: { path: file, sessionId } }, unpublished);
      expect(unpublished.status).toBe(404);
      await event.reply({ text: 'tool output', deliverables: [{ path: file, kind: 'code' }] });
      return { kind: 'handled' };
    } });
    const result = await h.routes.get('POST /send')!({ body: { sessionId, text: 'show spill' } }, {});
    const spill = result.replies[0].deliverables[0].path;
    const file = h.routes.get('GET /file')!;
    const response = { ...fakeSseRes(), end: vi.fn() };
    file({ query: { path: spill, sessionId } }, response);
    expect(response.end).toHaveBeenCalledWith(Buffer.from('complete tool output'));
    const denied = fakeSseRes();
    file({ query: { path: spill, sessionId: 'private:other' } }, denied);
    expect(denied.status).toBe(404);
  });

  it('POST /send 接收数据文件并交给 ingress（event.files），用于写入会话工作区', async () => {
    let received: any;
    const h = await setup(undefined, {
      dispatch: async (event) => {
        received = event;
        return { kind: 'handled' };
      },
    });
    const sendRoute = h.routes.get('POST /send')!;
    const csv = Buffer.from('月份,金额\n1,100\n', 'utf8').toString('base64');
    const res = await sendRoute({
      body: {
        sessionId: 'private:files',
        chatType: 'private',
        text: '',
        files: [{ name: '销售.csv', data: `data:text/csv;base64,${csv}` }],
      },
    }, {});
    expect(res.ok).toBe(true);
    expect(received.files).toHaveLength(1);
    expect(received.files[0].name).toBe('销售.csv');
    expect(Buffer.from(received.files[0].data).toString('utf8')).toContain('月份,金额');

    const rejected = await sendRoute({
      body: { sessionId: 'private:files', chatType: 'private', text: 'x', files: [{ name: 'evil.exe', data: 'data:application/octet-stream;base64,AA==' }] },
    }, {});
    expect(rejected.ok).toBe(false);
    expect(String(rejected.error)).toContain('仅支持');
  });

});

/**
 * 原生 WebChatView 静态门禁：会话加载/发送/SSE 兜底/文件下载与沙箱进度是前端主路径。
 * 没有 headless 浏览器常驻 CI，这里锁住关键钩子，防止回退成只有 iframe 或纯文本。
 */
describe('WebChatView live-render wiring (static gate)', () => {
  const source = fs.readFileSync(path.resolve('web/src/views/WebChatView.tsx'), 'utf8');

  it('loads sessions and sends messages through the extension API', () => {
    expect(source).toContain('/sessions?limit=100');
    expect(source).toContain('/send');
    expect(source).toContain('isAtBot: true');
    expect(source).toContain('loadSessions');
  });

  it('renders workspace file attachments through the authenticated file endpoint', () => {
    expect(source).toContain('files');
    expect(source).toContain('/file?');
    expect(source).toContain('authHeaders()');
    expect(source).toContain('URL.createObjectURL');
  });

  it('shows sandbox progress while a task is running', () => {
    expect(source).toContain('SANDBOX_HINTS');
    expect(source).toContain('沙箱任务执行中');
    expect(source).toContain('sending');
  });

  it('renders image replies and telemetry chips', () => {
    expect(source).toContain('message.images');
    expect(source).toContain('cacheHitRate');
    expect(source).toContain('sandbox_exec');
  });

  it('preserves the selected quote on mouse down and disables streamed card actions', () => {
    expect(source).toMatch(/onMouseDown=\{\(event\) => event\.preventDefault\(\)\}\s+onClick=\{\(\) => quoteMessage\(message\)\}/);
    expect(source).toContain('<MarkdownText text={streaming.text} actionsDisabled />');
  });

  it('keeps the draft stream across unrelated saved messages and merges the failed POST receipt', () => {
    const savedHandler = source.match(/if \(event === 'message_saved'\) \{[\s\S]*?\n        \}/)?.[0];
    expect(savedHandler).toContain('mergeSavedMessages');
    expect(savedHandler).toContain("if (saved.role === 'assistant') setStreaming(EMPTY_STREAM)");
    expect(source).toContain("if (event === 'done' || event === 'failed') setStreaming(EMPTY_STREAM)");
    const sendHandler = source.slice(source.indexOf('  const send = async'), source.indexOf('  const activeSession ='));
    expect(sendHandler).toMatch(/mergeSavedMessages\(current, saved\)[\s\S]*if \(!data\.ok\)/);
  });

});
