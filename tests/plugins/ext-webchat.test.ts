import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from '../../src/contracts.ts';
import { spillToolOutput, resolveToolSpill } from '../../src/engine/tool-spill.ts';
import { workspaceDirOf } from '../../src/shared/workspace.ts';
import * as webchat from '../../plugins/ext-webchat/index.ts';
import { matchesReceipt, reconcile, type SendAttempt } from '../../web/src/views/webchat/receipts.ts';
import { cleanVersions } from '../../plugins/ext-webchat/deliveries.ts';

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
    const events = new EventEmitter();
    const state = {
      status: 0, headers: {} as Record<string, unknown>, frames: [] as string[],
      writableEnded: false, destroyed: false, ended: false,
      writeHead(status: number, headers?: Record<string, unknown>) { state.status = status; state.headers = headers ?? {}; },
      write(chunk: string) { state.frames.push(String(chunk)); },
      end() { state.ended = true; state.writableEnded = true; events.emit('close'); },
      once: events.once.bind(events),
      off: events.off.bind(events),
      close() { state.destroyed = true; events.emit('close'); },
    };
    return state;
  }

  /**
   * 打开一条 /stream/:sessionId SSE：返回 fake res 与 close 触发器。
   * 关键断言点：handler 必须返回一个 pending Promise，直到客户端断开才 resolve
   * —— webui 扩展路由会在 handler 返回后兜底 sendJson（对已写头响应直接 res.end()），
   * 提前 resolve 会让 SSE 在 ready 后被立刻关闭（本次修复的根因）。
   * opts 用于模拟"断开早于挂监听"的窄窗口：连接在 handler 启动前就已 destroyed/writableEnded，
   * 或 close 在 once('close') 注册的同一栈内派发。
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
    if (opts.closeOnAttach) {
      const once = res.once;
      res.once = (event, listener) => {
        const result = once(event, listener);
        if (event === 'close') res.close();
        return result;
      };
    }
    const req = { params: { sessionId: sid }, destroyed: Boolean(opts.reqDestroyed) };
    const pending = Promise.resolve(handler(req, res));
    const settled = { done: false, error: undefined as unknown };
    pending.then(() => { settled.done = true; }, (err) => { settled.done = true; settled.error = err; });
    return { res, pending, settled, close: res.close };
  }

  const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

  interface ParsedSseFrame {
    event: string;
    data: Record<string, unknown>;
  }

  function parseSseFrames(res: { frames: string[] }): ParsedSseFrame[] {
    return res.frames.flatMap((frame) => {
      const lines = frame.trim().split('\n');
      const event = lines.find((line) => line.startsWith('event: '))?.slice('event: '.length);
      const data = lines.find((line) => line.startsWith('data: '))?.slice('data: '.length);
      if (!event || data === undefined) return [];
      return [{ event, data: JSON.parse(data) as Record<string, unknown> }];
    });
  }

  function activeTurnIds(res: { frames: string[] }): string[] {
    return parseSseFrames(res)
      .filter(({ event, data }) => event === 'state' && data.active === true)
      .map(({ data }) => {
        if (typeof data.turnId !== 'string') throw new Error('active state is missing turnId');
        return data.turnId;
      });
  }

  type AudioFixtureKind = 'webm' | 'ogg' | 'wav' | 'mp4' | 'mp3';

  function audioFixture(kind: AudioFixtureKind): Buffer {
    if (kind === 'webm') return Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x42, 0x86, 0x81, 0x01]);
    if (kind === 'ogg') return Buffer.from('OggS\0\x02\0\0\0\0\0\0', 'latin1');
    if (kind === 'wav') return Buffer.from('RIFF\x24\0\0\0WAVEfmt ', 'latin1');
    if (kind === 'mp4') return Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypM4A ', 'latin1')]);
    return Buffer.from('ID3\x04\0\0\0\0\0\0', 'latin1');
  }

  async function setup(dir?: string, opts: {
    dispatch?: Context['ingress']['submit'];
    config?: Record<string, unknown>;
    pipelineConfig?: Record<string, unknown>;
    isSlashOnlyCommand?: Context['pipeline']['isSlashOnlyCommand'];
    authDisabled?: boolean;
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
      isAuthDisabled: () => Boolean(opts.authDisabled),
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

  function historyPage(h: Harness, id: string) {
    const page = h.routes.get('GET /sessions/:id/messages')!({ params: { id }, query: { limit: 100 } });
    expect(page.ok).toBe(true);
    return page;
  }

  it('uses the prefixed outbound text and falls back to segments or forward nodes when text is absent', async () => {
    const stored: string[] = [];
    const adapter = webchat.createWebChatPlatformAdapter({
      persistReply: (_sessionId, payload) => {
        stored.push(payload.text);
        return { role: 'assistant', atomId: crypto.randomUUID(), text: payload.text, ts: '2026-12-03T00:00:00.000Z' };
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
    // 历史只追加，不能把磁盘也压缩到最近 100 条。
    const fullRewrites = writeSpy.mock.calls.filter((c) => c.length === 2 && String(c[0]).endsWith('.jsonl'));
    expect(fullRewrites).toHaveLength(0);
    expect(elapsed).toBeLessThan(3000);

    const first = h.routes.get('GET /sessions')!({}, {});
    expect(first.sessions).toHaveLength(1);
    expect(first.sessions[0]).not.toHaveProperty('messages');
    const latest = historyPage(h, first.sessions[0].id);
    expect(latest.messages).toHaveLength(100);
    expect(latest.messages[99].text).toBe('msg-999');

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
    const s1 = historyPage(restarted, 'private:s1');
    expect(s1.messages).toHaveLength(100);
    expect(s1.messages[0].text).toBe('msg-900');
    expect(s1.messages[99].text).toBe('msg-999');
  });

  it('只取元数据，倒读跨块 UTF-8；追加后仍能用原游标翻到首条', async () => {
    const h = await setup();
    const params = { id: 'private:long-history' };
    for (let i = 0; i < 560; i++) await h.send(params.id, `${i}:${'测🚲'.repeat(i === 300 ? 20000 : 120)}`);
    const read = vi.spyOn(fs, 'readSync');
    const whole = vi.spyOn(fs, 'readFileSync');
    const meta = h.routes.get('GET /sessions')!({});
    expect(meta.sessions[0]).not.toHaveProperty('messages');
    expect(read).not.toHaveBeenCalled();
    const page = h.routes.get('GET /sessions/:id/messages')!;
    let result = page({ params, query: { limit: 10 } });
    expect(result.messages).toHaveLength(10);
    expect(read).toHaveBeenCalledTimes(1);
    await h.send(params.id, 'new');
    const rows = result.messages;
    while (result.before) {
      result = page({ params, query: { before: String(result.before) } });
      rows.unshift(...result.messages);
    }
    expect(whole.mock.calls.some(([file]) => String(file).endsWith('.jsonl'))).toBe(false);
    expect(rows.map(({ text }: { text: string }) => Number(text.split(':')[0]))).toEqual(Array.from({ length: 560 }, (_, i) => i));
    expect(rows[300].text).toBe(`300:${'测🚲'.repeat(20000)}`);
    for (const before of ['-1', '2', '0.5', '999999999999999']) expect(page({ params, query: { before } }).ok).toBe(false);
  });

  it('检索只匹配本会话正文；按已存 ID 与游标定位和分页', async () => {
    const h = await setup();
    const params = { id: 'private:search' };
    await h.send(params.id, 'first');
    await h.send('private:other', '私密 Hit');
    const file = path.join(h.dir, 'plugin-data/ext-webchat/messages', `${Buffer.from(params.id).toString('base64url')}.jsonl`);
    fs.appendFileSync(file, Array.from({ length: 23 }, (_, i) => JSON.stringify({
      role: 'assistant', atomId: crypto.randomUUID(), text: `第 ${i} 条 Hit`, ts: '2026-01-01', reasoning: '隐私', files: [{ file: '隐私' }],
    })).join('\n') + '\n');
    const search = h.routes.get('POST /sessions/:id/search')!;
    const first = await search({ params, body: { q: 'hit' } });
    expect(first.hits).toHaveLength(20);
    expect(JSON.stringify(first)).not.toMatch(/隐私|私密/);
    expect((await search({ params, body: { q: '隐私' } })).hits).toEqual([]);
    expect((await search({ params, body: { q: 'hit', before: first.before } })).hits).toHaveLength(3);
    await h.send(params.id, 'new');
    const page = h.routes.get('GET /sessions/:id/messages')!({ params, query: { before: first.hits[0].cursor } });
    expect(page.messages).toHaveLength(24);
    expect(page.messages.at(-1)).toMatchObject({ atomId: first.hits[0].atomId, text: '第 22 条 Hit' });
    expect(page.messages.at(-1)).not.toHaveProperty('reasoning');
  });

  it.each(['group', 'private'])('从 %s 消息建只读快照，不重放、不继承文件与思考，新回合只进入分支', async (chatType) => {
    const seen: string[] = [];
    const h = await setup(undefined, { pipelineConfig: { displayReasoningText: true }, dispatch: async (event) => {
      seen.push(event.sessionId);
      event.onProgress?.({ kind: 'reasoning', text: 'Secret thoughts' });
      await event.reply({ text: 'reply', files: [{ name: 'private.txt', file: 'private.txt' }], deliverables: [{ kind: 'code', path: 'private.txt' }] });
      return { kind: 'handled' };
    } });
    const params = { id: `${chatType}:source` };
    const send = h.routes.get('POST /send')!;
    const post = await send({ body: { sessionId: params.id, chatType, text: 'start' } });
    const anchor = post.replies[0];
    await h.send(params.id, 'after');
    const branch = h.routes.get('POST /sessions/:id/branch')!;
    expect(branch({ params, body: { cursor: anchor.cursor, atomId: 'invalid' } }).ok).toBe(false);
    const { session } = branch({ params, body: { cursor: anchor.cursor, atomId: anchor.atomId } });
    expect(seen).toEqual([params.id]);
    expect(session.id).not.toBe(params.id);
    expect(session.id.startsWith(`${chatType}:`)).toBe(true);
    const page = h.routes.get('GET /sessions/:id/messages')!;
    const copy = page({ params: { id: session.id } });
    expect(copy.messages).toHaveLength(2);
    expect(copy.messages[1]).toMatchObject({ role: 'assistant', text: 'reply', snapshot: true });
    expect(copy.messages[1].atomId).not.toBe(anchor.atomId);
    expect(JSON.stringify(copy)).not.toMatch(/private.txt|Secret thoughts|after|deliverables/);
    const sourceStream = openSse(h.routes, params.id);
    const stream = openSse(h.routes, session.id);
    await send({ body: { sessionId: session.id, chatType, text: 'continued' } });
    expect(seen).toEqual([params.id, session.id]);
    expect(stream.res.frames.join('')).toContain('continued');
    expect(sourceStream.res.frames.join('')).not.toContain('continued');
    expect(page({ params }).messages).toHaveLength(3);
    stream.close(); sourceStream.close();
    await Promise.all([stream.pending, sourceStream.pending]);
    h.routes.get('DELETE /sessions/:id')!({ params });
    expect(page({ params: { id: session.id } }).messages).toHaveLength(4);
  });

  it('语音必须按消息位置复核发布，缺位置、错行和分支都不能使用源地址', async () => {
    const audioName = `${crypto.randomUUID()}.mp3`;
    const sessionId = 'private:old-audio';
    const h = await setup(undefined, { dispatch: async (event) => {
      await event.reply({ text: 'audio', records: [path.join(h.dir, 'cache/ext-tts', audioName)] });
      return { kind: 'handled' };
    } });
    fs.mkdirSync(path.join(h.dir, 'cache/ext-tts'), { recursive: true });
    fs.writeFileSync(path.join(h.dir, 'cache/ext-tts', audioName), audioFixture('mp3'));
    const result = await h.routes.get('POST /send')!({ body: { sessionId, text: 'read' } });
    const { cursor, atomId } = result.replies[0];
    for (let i = 0; i < 205; i++) await h.send(sessionId, `later-${i}`);
    const copy = h.routes.get('POST /sessions/:id/branch')!({ params: { id: sessionId }, body: { cursor, atomId } });
    const audio = (id: string, at?: number) => {
      const res = fakeSseRes();
      h.routes.get('GET /audio')!({ query: { sessionId: id, name: audioName, cursor: at?.toString() } }, res);
      return res.status;
    };
    expect(audio(sessionId, cursor)).toBe(200);
    expect(audio(sessionId)).toBe(404);
    expect(audio(sessionId, result.message.cursor)).toBe(404);
    expect(audio(copy.session.id, cursor)).toBe(404);
  });

  it('分支写索引失败不发布半成品、不修改来源', async () => {
    const h = await setup();
    const params = { id: 'group:original' };
    await h.send(params.id, 'unchanged');
    const page = h.routes.get('GET /sessions/:id/messages')!;
    const original = page({ params });
    const write = fs.writeFileSync;
    const spy = vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
      if (String(file).includes('sessions.json')) throw new Error('unavailable');
      write(file, data, options);
    });
    expect(h.routes.get('POST /sessions/:id/branch')!({ params, body: original.messages[0] }).ok).toBe(false);
    spy.mockRestore();
    expect(page({ params })).toEqual(original);
    expect(h.routes.get('GET /sessions')!({}).total).toBe(1);
    expect(fs.readdirSync(path.join(h.dir, 'plugin-data/ext-webchat/messages'))).toHaveLength(1);
  });

  it.each([{ messages: [] }, { messages: [{ role: 'user', text: '旧消息', ts: '2026-01-01' }] }])('拒绝内嵌消息，保留原索引且不创建消息文件 %#', async ({ messages }) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-webchat-legacy-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const pluginDir = path.join(dir, 'plugin-data', 'ext-webchat');
    fs.mkdirSync(pluginDir, { recursive: true });
    const original = JSON.stringify([{
      id: 'private:legacy', chatType: 'private', title: 'private:legacy', updatedAt: '2026-01-01T00:00:00.000Z',
      messages,
    }]);
    const file = path.join(pluginDir, 'sessions.json');
    fs.writeFileSync(file, original);
    await expect(setup(dir)).rejects.toThrow(/会话元数据/);
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
    expect(fs.readdirSync(pluginDir)).toEqual(['sessions.json']);
  });

  it.each(['缺 ID', '无末尾 LF', '损坏行', '空文件'])('拒绝读取、检索、分支和续写异常历史：%s', async (kind) => {
    const h = await setup();
    const params = { id: 'private:broken' };
    await h.send(params.id, '原消息');
    await h.ctx.root.fiber.dispose();
    const pluginDir = path.join(h.dir, 'plugin-data/ext-webchat');
    const file = path.join(pluginDir, 'messages', `${Buffer.from(params.id).toString('base64url')}.jsonl`);
    const index = path.join(pluginDir, 'sessions.json');
    const original = fs.readFileSync(index, 'utf8');
    const valid = fs.readFileSync(file, 'utf8');
    const broken = kind === '缺 ID' ? `${JSON.stringify({ role: 'user', text: '旧消息', ts: '2026-01-01' })}\n${valid}`
      : kind === '无末尾 LF' ? valid.trimEnd() : kind === '损坏行' ? `{bad\n${valid}` : '';
    fs.writeFileSync(file, broken);
    const restarted = await setup(h.dir);
    const { routes } = restarted;
    expect(routes.get('GET /sessions/:id/messages')!({ params })).toMatchObject({ ok: false, error: expect.any(String) });
    expect((await routes.get('POST /sessions/:id/search')!({ params, body: { q: '消息' } })).ok).toBe(false);
    const body = { cursor: Buffer.byteLength(broken) - 1, atomId: JSON.parse(valid).atomId };
    expect(routes.get('POST /sessions/:id/branch')!({ params, body }).ok).toBe(false);
    expect((await routes.get('POST /send')!({ body: { sessionId: params.id, text: '拒绝写入' } })).ok).toBe(false);
    expect(routes.get('DELETE /sessions/:id')!({ params }).ok).toBe(false);
    await restarted.ctx.root.fiber.dispose();
    expect(fs.readFileSync(file, 'utf8')).toBe(broken);
    expect(fs.readFileSync(index, 'utf8')).toBe(original);
  });

  it('不接管无索引的历史，也不重建已索引但缺失的历史', async () => {
    const h = await setup();
    const id = 'private:missing';
    const orphan = 'private:orphan';
    await h.send(id, '原消息');
    const file = (sid: string) => path.join(h.dir, 'plugin-data/ext-webchat/messages', `${Buffer.from(sid).toString('base64url')}.jsonl`);
    const original = fs.readFileSync(file(id));
    fs.renameSync(file(id), file(orphan));
    for (const sessionId of [id, orphan]) {
      expect(h.routes.get('GET /sessions/:id/messages')!({ params: { id: sessionId } }).ok).toBe(false);
      expect((await h.routes.get('POST /send')!({ body: { sessionId, text: '拒绝写入' } })).ok).toBe(false);
      expect(h.routes.get('DELETE /sessions/:id')!({ params: { id: sessionId } }).ok).toBe(false);
    }
    expect(fs.existsSync(file(id))).toBe(false);
    expect(fs.readFileSync(file(orphan))).toEqual(original);
  });

  it('删除当前格式的会话时同时移除 JSONL 文件', async () => {
    const h = await setup();
    const id = 'private:delete';
    await h.send(id, '第一条');
    await h.send(id, '第二条');
    const jsonl = path.join(h.dir, 'plugin-data/ext-webchat/messages', `${Buffer.from(id).toString('base64url')}.jsonl`);
    expect(fs.readFileSync(jsonl, 'utf8').trim().split('\n')).toHaveLength(2);

    h.routes.get('DELETE /sessions/:id')!({ params: { id } }, {});
    expect(h.routes.get('GET /sessions')!({}, {}).sessions).toHaveLength(0);
    expect(fs.existsSync(jsonl)).toBe(false);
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
    expect(historyPage(restarted, longSid).messages).toContainEqual(expect.objectContaining({ text: '超长会话' }));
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
    // 列表只返回元数据和分页提示。
    expect(list.sessions[0]).not.toHaveProperty('messages');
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

  it('keeps a replacement stream registered when an earlier connection closes late', async () => {
    const h = await setup();
    const sid = 'private:sse-replacement';
    const old = openSse(h.routes, sid);
    old.res.destroyed = true;
    await h.send(sid, 'prune ended connection');

    const replacement = openSse(h.routes, sid);
    old.close();
    await old.pending;
    try {
      await h.send(sid, 'send to replacement');
      expect(replacement.res.frames.join('')).toContain('send to replacement');
    } finally {
      replacement.close();
      await replacement.pending;
    }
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
    const firstActiveTurnIds = activeTurnIds(first.res);
    const secondActiveTurnIds = activeTurnIds(second.res);
    expect(firstActiveTurnIds).toHaveLength(1);
    expect(secondActiveTurnIds).toEqual(firstActiveTurnIds);
    const turnId = firstActiveTurnIds[0]!;
    const firstFrames = parseSseFrames(first.res);
    const activeIndex = firstFrames.findIndex(({ event, data }) => event === 'state' && data.active === true);
    const userSavedIndex = firstFrames.findIndex(({ event, data }) =>
      event === 'message_saved'
      && typeof data.message === 'object'
      && data.message !== null
      && (data.message as { role?: unknown }).role === 'user');
    expect(activeIndex).toBeGreaterThanOrEqual(0);
    expect(activeIndex).toBeLessThan(userSavedIndex);
    const abort = h.routes.get('POST /sessions/:id/abort')!;
    expect(abort({ params: { id: sessionId }, body: { turnId } })).toEqual({ ok: true, aborted: true });
    expect(signal!.aborted).toBe(true);
    expect(abort({ params: { id: sessionId }, body: { turnId } })).toEqual({ ok: true, aborted: false });
    const afterAbort = openSse(h.routes, sessionId);
    expect(parseSseFrames(afterAbort.res).map(({ event }) => event)).toEqual(['ready', 'state']);
    expect(parseSseFrames(afterAbort.res)[1]!.data).toEqual({ sessionId, active: false });
    expect(afterAbort.res.frames.join('')).not.toContain('event: resume');
    release();
    expect(await sending).toMatchObject({ ok: false, error: '本轮已中止。', replies: [] });
    for (const client of [first, second]) {
      const terminal = client.res.frames.filter((frame) => frame.startsWith('event: done'));
      expect(terminal).toEqual([`event: done\ndata: ${JSON.stringify({ sessionId, aborted: true, turnId })}\n\n`]);
      expect(client.res.frames.join('')).not.toContain('late');
      expect(client.res.frames.join('')).not.toContain('event: failed');
    }
    expect(other.res.frames.join('')).not.toContain('event: done');
    for (const client of [first, second, other, afterAbort]) client.close();
    await Promise.all([first.pending, second.pending, other.pending, afterAbort.pending]);
  });

  it('returns aborted false without an active turn and cleans up completed turns', async () => {
    const h = await setup();
    const sessionId = 'private:idle';
    const abort = () => h.routes.get('POST /sessions/:id/abort')!({
      params: { id: sessionId },
      body: { turnId: 'stale-turn' },
    });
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
      const turnId = activeTurnIds(stream.res).at(-1)!;
      expect(abort({ params: { id: sessionId }, body: { turnId } })).toEqual({ ok: true, aborted: true });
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
    const stream = openSse(h.routes, sessionId);
    const send = () => h.routes.get('POST /send')!({ body: { sessionId, text: 'hello' } });
    const abort = (turnId: string) => h.routes.get('POST /sessions/:id/abort')!({
      params: { id: sessionId },
      body: { turnId },
    });
    const first = send();
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    const firstTurnId = activeTurnIds(stream.res).at(-1)!;
    expect(await send()).toMatchObject({ ok: false });
    expect(signals).toHaveLength(1);
    expect(abort(firstTurnId).aborted).toBe(true);
    const second = send();
    await vi.waitFor(() => expect(signals).toHaveLength(2));
    const secondTurnId = activeTurnIds(stream.res).at(-1)!;
    expect(abort(firstTurnId).aborted).toBe(false);
    expect(signals[1].aborted).toBe(false);
    releases[0]();
    await first;
    expect(signals[1].aborted).toBe(false);
    expect(abort(secondTurnId).aborted).toBe(true);
    expect(signals[1].aborted).toBe(true);
    releases[1]();
    await second;
    stream.close();
    await stream.pending;
  });

  it('keeps a late terminal from an aborted turn out of the next turn', async () => {
    let releaseFirst = () => {};
    const firstHeld = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const signals: AbortSignal[] = [];
    const h = await setup(undefined, { dispatch: async (event, signal) => {
      signals.push(signal!);
      if (signals.length === 1) {
        await firstHeld;
        event.onProgress?.({ kind: 'delta', text: 'late first delta' });
        await event.reply('late first reply');
        throw new Error('late first failure');
      }
      event.onProgress?.({ kind: 'delta', text: 'second delta' });
      await event.reply('second reply');
      return { kind: 'handled' };
    } });
    const sessionId = 'private:late-terminal';
    const stream = openSse(h.routes, sessionId);
    const send = (text: string) => h.routes.get('POST /send')!({ body: { sessionId, text } });

    const first = send('first');
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    const firstTurnId = activeTurnIds(stream.res).at(-1)!;
    expect(h.routes.get('POST /sessions/:id/abort')!({
      params: { id: sessionId },
      body: { turnId: firstTurnId },
    })).toEqual({
      ok: true,
      aborted: true,
    });

    const second = send('second');
    await vi.waitFor(() => expect(signals).toHaveLength(2));
    await second;
    const secondTurnId = activeTurnIds(stream.res).at(-1)!;
    expect(secondTurnId).not.toBe(firstTurnId);

    releaseFirst();
    expect(await first).toMatchObject({ ok: false, error: '本轮已中止。', replies: [] });
    await flush();

    const terminal = parseSseFrames(stream.res).filter(({ event }) => event === 'done' || event === 'failed');
    expect(terminal).toEqual([
      { event: 'done', data: { sessionId, aborted: true, turnId: firstTurnId } },
      { event: 'done', data: { sessionId, replyCount: 1, turnId: secondTurnId } },
    ]);
    expect(stream.res.frames.join('')).not.toContain('late first');

    stream.close();
    await stream.pending;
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

  it.each(['group', 'private'])('POST /send 不为 %s 补默认会话或复用模拟身份', async (chatType) => {
    const h = await setup();
    for (const sessionId of [undefined, '', [`${chatType}:fake`]]) {
      const result = await h.routes.get('POST /send')!({ body: { sessionId, chatType, groupId: 'fallback', text: 'hi' } });
      expect(result).toMatchObject({ ok: false, error: '非法 sessionId' });
    }
    expect(h.routes.get('GET /sessions')!({}).total).toBe(0);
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

  it('announces a new turn to already-connected clients before progress frames', async () => {
    const h = await setup(undefined, {
      dispatch: async (event) => {
        event.onProgress?.({ kind: 'delta', text: 'streaming text' });
        await event.reply('final reply');
        return { kind: 'handled' };
      },
    });
    const sessionId = 'private:live-state';
    const sse = openSse(h.routes, sessionId);
    await flush();
    sse.res.frames.length = 0;

    const post = await h.routes.get('POST /send')!({ body: { sessionId, text: 'hi' } }, {});
    expect(post).toMatchObject({ ok: true, replies: [{ text: 'final reply' }] });
    await flush();

    const frames = parseSseFrames(sse.res);
    const stateIndex = frames.findIndex(({ event, data }) => event === 'state' && data.active === true);
    const deltaIndex = frames.findIndex(({ event }) => event === 'delta');
    expect(stateIndex).toBeGreaterThanOrEqual(0);
    expect(deltaIndex).toBeGreaterThan(stateIndex);
    const state = frames[stateIndex]!;
    const turnId = state.data.turnId;
    expect(turnId).toEqual(expect.any(String));
    expect(frames[deltaIndex]!.data).toMatchObject({
      sessionId,
      turnId,
      text: 'streaming text',
      seq: 1,
    });
    expect(frames.filter(({ event }) => event === 'done')).toEqual([
      { event: 'done', data: { sessionId, replyCount: 1, turnId } },
    ]);

    sse.close();
    await sse.pending;
  });

  it.each([
    { label: 'ingress rejection', receipt: { kind: 'rejected', reason: 'internal-detail' }, error: '本轮未进入处理流程。' },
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
    const frames = parseSseFrames(sse.res);
    const active = frames.find(({ event, data }) => event === 'state' && data.active === true);
    expect(active).toBeTruthy();
    const turnId = active!.data.turnId;
    expect(turnId).toEqual(expect.any(String));
    const saved = [post.message, ...post.replies];
    expect(frames.filter(({ event }) => event === 'message_saved').map(({ data }) => data.message)).toEqual(saved);
    expect(frames.filter(({ event }) => event === 'done' || event === 'failed')).toEqual([
      error ? { event: 'failed', data: { sessionId, message: error, turnId } }
        : { event: 'done', data: { sessionId, replyCount: post.replies.length, turnId } },
    ]);
    expect(JSON.stringify(post)).not.toContain('internal-detail');
    expect(historyPage(h, sessionId).messages).toEqual(saved);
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
    const proactiveSaved = sse.res.frames
      .filter((frame) => frame.startsWith('event: message_saved'))
      .map((frame) => JSON.parse(frame.split('\n')[1]!.slice('data: '.length)) as {
        turnId?: string;
        message: { text: string };
      })
      .find(({ message }) => message.text === '主动消息也要离线可见');
    expect(proactiveSaved?.turnId).toBeUndefined();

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
      expect(historyPage(h, 'private:meta-fail').messages).toContainEqual(expect.objectContaining({ text: '元数据写失败也不能丢这条消息' }));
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

    const session = historyPage(h, 'group:media');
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
    let savedReply = () => {};
    const replySaved = new Promise<void>((resolve) => { savedReply = resolve; });
    let releaseReply = () => {};
    const replyHeld = new Promise<void>((resolve) => { releaseReply = resolve; });
    const h = await setup(undefined, { pipelineConfig: { displayReasoningText: true }, dispatch: async (event) => {
      event.onProgress?.({ kind: 'reasoning', text: 'step 1. ' });
      event.onProgress?.({ kind: 'reasoning', text: 'step 2.' });
      event.onProgress?.({ kind: 'delta', text: 'stream draft' });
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
      savedReply();
      await replyHeld;
      return { kind: 'handled' };
    } });
    const sessionId = 'private:telemetry';
    const sse = openSse(h.routes, sessionId);
    const sending = h.routes.get('POST /send')!({ body: { sessionId, text: 'hi' } }, {});
    await replySaved;
    const resumed = openSse(h.routes, sessionId);
    await flush();
    const resumedFrames = resumed.res.frames.map((frame) => {
      const [event, data] = frame.trim().split('\n');
      return { event: event!.slice('event: '.length), data: JSON.parse(data!.slice('data: '.length)) };
    });
    expect(resumedFrames[1]).toMatchObject({
      event: 'resume',
      data: { active: true, text: '', reasoning: 'step 1. step 2.', turnId: expect.any(String) },
    });
    releaseReply();
    const post = await sending;
    const savedFrames = sse.res.frames.filter((frame) => frame.startsWith('event: message_saved\n'))
      .map((frame) => JSON.parse(frame.split('\n')[1]!.slice('data: '.length)) as {
        turnId?: string;
        message: Record<string, unknown>;
      });
    const saved = savedFrames.map(({ message }) => message);
    expect(saved[0]).toEqual(post.message);
    expect(saved[1].reasoning).toBeUndefined();
    expect(saved[2]).toEqual(post.replies[0]);
    expect(savedFrames[0].turnId).toBeUndefined();
    expect(savedFrames[1].turnId).toBeUndefined();
    expect(savedFrames[2].turnId).toBe(resumedFrames[1]!.data.turnId);
    expect(post.replies).toHaveLength(1);
    expect(post.replies[0].reasoning).toBe('step 1. step 2.');
    expect(post.replies[0].telemetry).toMatchObject({
      compileMs: 12, reasonMs: 340, totalMs: 360, promptTokens: 1000,
      cachedTokens: 700, completionTokens: 80, cacheHitRate: 0.7,
    });
    expect(post.replies[0].telemetry.tools).toContain('weather_query');
    for (const stream of [sse, resumed]) stream.close();
    await Promise.all([sse.pending, resumed.pending]);
    await h.ctx.root.fiber.dispose();
    const fresh = await setup(h.dir, { pipelineConfig: { displayReasoningText: true } });
    expect(historyPage(fresh, sessionId).messages).toEqual(saved);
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
    expect(historyPage(h, sessionId).messages)
      .toContainEqual(expect.objectContaining({ role: 'user', text: 'hi' }));
    expect(historyPage(h, sessionId).messages)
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
    const visible = historyPage(h, sessionId);
    expect(visible.messages.find((message: any) => message.role === 'assistant')?.reasoning).toBe('旧思考');

    await h.ctx.root.fiber.dispose();
    const hidden = await setup(h.dir, { pipelineConfig: { displayReasoningText: false } });
    const afterRestart = historyPage(hidden, sessionId);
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
    expect((await h.routes.get('POST /send')!({ body: { sessionId, text: 'retry' } })).ok).toBe(true);
    expect(historyPage(h, sessionId).messages).toEqual([expect.objectContaining({ text: 'retry' })]);
    sse.close();
    await sse.pending;
  });

  it('v2.1.6: 超过 50 个活跃会话后仍能从磁盘回读旧会话', async () => {
    const h = await setup();
    for (let i = 0; i < 55; i++) await h.send(`private:cap-${i}`, `m-${i}`);
    const listed = await h.routes.get('GET /sessions')!({ query: { limit: 100 } }, {});
    expect((listed as { total: number }).total).toBe(55);
    expect(listed.sessions).toContainEqual(expect.objectContaining({ id: 'private:cap-0' }));
    expect(historyPage(h, 'private:cap-0').messages).toHaveLength(1);
  });

  it.each([true, false])('体检只返回运行中的记忆开关，不附带会话或身份：%s', async allowObserveMemory => {
    const h = await setup(undefined, { config: { allowObserveMemory, mockUserId: 'other-person' } });
    await h.send('private:secret', '不应出现在体检中');
    expect(await h.routes.get('GET /memory-status')!({})).toEqual({ allowObserveMemory });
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

  it('rejects misplaced pairing codes before decoding attachments or publishing history', async () => {
    const dispatch = vi.fn();
    const h = await setup(undefined, { dispatch });
    const sessionId = 'private:codes';
    const code = `ＫＳ- Ｌ１-\u200b${'F'.repeat(32)}`;
    for (const extra of [{ text: code }, { quoted: { text: 'x'.repeat(4100) + code } }, { quoted: { senderName: code } }]) {
      const result = await h.routes.get('POST /send')!({ body: { text: '你好', sessionId, requestId: 'one', ...extra } });
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining('关联码') });
    }
    expect(dispatch).not.toHaveBeenCalled();
    expect(h.routes.get('GET /sessions/:id/requests/:requestId')!({ params: { id: sessionId, requestId: 'one' } })).toMatchObject({ received: false });
  });

  it('请求回包丢失后从原行对账；并发、原回合失败和重启均不能再执行，异会话隔离', async () => {
    const sessionId = 'private:retry';
    const requestId = 'retry-1';
    const ids: string[] = [];
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const dispatch: Context['ingress']['submit'] = async event => {
      ids.push(event.messageId!);
      event.onProgress?.({ kind: 'tool_end', tool: 'create_task' });
      await hold;
      throw new Error('结果未确认');
    };
    const h = await setup(undefined, { dispatch });
    const sse = openSse(h.routes, sessionId);
    const post = h.routes.get('POST /send')!;
    const lookup = h.routes.get('GET /sessions/:id/requests/:requestId')!;
    const params = { id: sessionId, requestId };
    const body: SendAttempt = { sessionId, requestId, text: '请帮忙处理', chatType: 'private', isAtBot: true,
      files: [{ name: 'x.txt', data: 'data:text/plain;base64,YQ==' }], quoted: { text: '上次', senderName: '我' } };
    expect(lookup({ params })).toMatchObject({ received: false });
    const first = post({ body });
    const replay = await post({ body });
    expect(replay).toMatchObject({ ok: true, received: true, duplicate: true, requestId, message: { atomId: ids[0] } });
    expect(ids).toHaveLength(1);
    const receipt = lookup({ params });
    expect(receipt.message).toEqual(replay.message);
    expect(receipt.message.files).toEqual([{ name: 'x.txt' }]);
    expect(lookup({ params: { ...params, id: 'private:else' } })).toMatchObject({ received: false });
    expect(sse.res.frames.join('')).not.toMatch(/requestHash|✓/);
    expect(JSON.stringify([receipt, historyPage(h, sessionId)])).not.toContain('requestHash');
    expect(parseSseFrames(sse.res).filter(frame => frame.event === 'message_saved')).toHaveLength(1);
    await expect(reconcile(body, async url => {
      expect(url).toContain('/sessions/private%3Aretry/requests/retry-1');
      return receipt;
    })).resolves.toEqual(receipt.message);
    for (const change of [{ text: '另外一条' }, { quoted: null }, { files: [{ name: 'x.txt', data: 'data:text/plain;base64,Yg==' }] }]) {
      expect(await post({ body: { ...body, ...change } })).toMatchObject({ ok: false, conflict: true });
    }
    release();
    expect(await first).toMatchObject({ ok: false, received: true, message: receipt.message });
    expect(await post({ body })).toMatchObject({ duplicate: true });
    for (let i = 0; i < 110; i++) await h.send(sessionId, `later ${i}`);
    sse.close();
    await h.ctx.root.fiber.dispose();
    const restarted = await setup(h.dir, { dispatch });
    expect(restarted.routes.get('GET /sessions/:id/requests/:requestId')!({ params })).toEqual(receipt);
    expect(await restarted.routes.get('POST /send')!({ body })).toMatchObject({ duplicate: true, message: receipt.message });
    expect(ids).toHaveLength(1);
    await restarted.routes.get('POST /send')!({ body: { ...body, sessionId: 'private:else' } });
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe(ids[1]);
  });

  it('同号斜杠写操作只提交一次，回执不泄露参数；非法编号不落盘', async () => {
    const dispatch = vi.fn(async () => ({ kind: 'handled' as const }));
    const h = await setup(undefined, { dispatch, isSlashOnlyCommand: () => true });
    const post = h.routes.get('POST /send')!;
    const sessionId = 'private:control';
    const body = { sessionId, requestId: 'approve-1', text: '/approve secret private reason' };
    for (const requestId of ['', '../q', 'x'.repeat(97), null, 1]) expect((await post({ body: { ...body, requestId } })).ok).toBe(false);
    expect(h.routes.get('GET /sessions')!({}).sessions).toEqual([]);
    const results = await Promise.all([post({ body }), post({ body })]);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(results[1]).toMatchObject({ duplicate: true, message: { text: '/approve' } });
    expect(JSON.stringify(results)).not.toMatch(/secret|requestHash/);
    expect(await post({ body: { ...body, text: '/approve other' } })).toMatchObject({ conflict: true });
  });

  it('带编号的新会话索引未写入时不发布、不执行，重试仍可首次送达', async () => {
    const dispatch = vi.fn(async () => ({ kind: 'handled' as const }));
    const h = await setup(undefined, { dispatch });
    const body = { sessionId: 'private:durable', requestId: 'once', text: '测试' };
    const post = h.routes.get('POST /send')!;
    const sse = openSse(h.routes, body.sessionId);
    const storePath = path.join(h.dir, 'plugin-data/ext-webchat/sessions.json');
    fs.mkdirSync(storePath, { recursive: true });
    expect(await post({ body })).toMatchObject({ ok: false, received: false });
    expect(sse.res.frames.join('')).not.toContain('event: message_saved');
    expect(dispatch).not.toHaveBeenCalled();
    fs.rmdirSync(storePath);
    expect(await post({ body })).toMatchObject({ ok: true, received: true });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(storePath)).toBe(true);
    sse.close();
  });

  it('前端仅接受已保存且同会话同编号的用户行，查询失败不变更草稿与附件引用', async () => {
    const attempt: SendAttempt = { sessionId: 'private:test', requestId: 'r', chatType: 'private', text: '改改', isAtBot: true,
      quoted: { messageId: 'u', senderName: '我', text: '引用原文' }, files: [{ delivery: { cursor: 8, path: 'x.md', sha256: 'a'.repeat(64) } }] };
    const draft = structuredClone(attempt);
    const message = { role: 'user' as const, text: '改改', atomId: 'x', cursor: 100, ts: '2026-01-01', requestId: 'r' };
    const receipt = { ok: true, received: true, requestId: 'r', sessionId: attempt.sessionId, message };
    expect(matchesReceipt(attempt, 'group:test', message)).toBe(false);
    for (const change of [{ snapshot: true }, { requestId: 'old' }, { role: 'assistant' as const }, { atomId: '' }, { cursor: 0 }]) {
      await expect(reconcile(attempt, async () => ({ ...receipt, message: { ...message, ...change } }))).rejects.toThrow();
    }
    await expect(reconcile(attempt, async () => ({ ...receipt, received: false, message: undefined }))).resolves.toBeUndefined();
    await expect(reconcile(attempt, async () => { throw new Error('offline'); })).rejects.toThrow('offline');
    expect(attempt).toEqual(draft);
  });

  it('未交付的工作区文件不能凭路径读取（包括同一会话）', async () => {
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

    await h.send('private:s1', '无附件');
    const denied = makeRes();
    handler!({ query: { sessionId: 'private:s1', path: 'note.md' } }, denied);
    expect(denied.status).toBe(404);
    expect(Buffer.concat(denied.chunks).toString('utf8')).not.toContain('会话笔记');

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
  it('lists only delivered workspace paths from the selected web session, not drafts or message text', async () => {
    const id = 'private:report';
    const h = await setup(undefined, { dispatch: async event => {
      await event.reply({ text: 'private message', files: [{ name: 'report.md', file: path.join(root, 'report.md') }],
        deliverables: [{ kind: 'markdown', path: 'report.md' }, { kind: 'file', path: '../other/secret.md' },
          { kind: 'file', path: '.hidden' }, { kind: 'file', path: 'https://example.org/file.pdf' }] });
      return { kind: 'handled' };
    } });
    const root = path.join(h.dir, 'workspaces', crypto.createHash('sha256').update(`web:${id}`).digest('hex').slice(0, 16));
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'report.md'), 'report');
    fs.writeFileSync(path.join(root, 'draft.md'), 'draft');
    const list = h.routes.get('GET /sessions/:id/deliveries')!;
    const params = { id };
    expect(list({ params }).ok).toBe(false);
    await h.routes.get('POST /send')!({ body: { sessionId: id, text: 'report' } }, {});
    const page = list({ params });
    expect(page.files).toEqual([{ path: 'report.md', cursor: expect.any(Number), ts: expect.any(String),
      bytes: 6, archived: true, sha256: crypto.createHash('sha256').update('report').digest('hex') }]);
    expect(JSON.stringify(page)).not.toContain('private message');
    const download = (file: string) => {
      const res = { writeHead: vi.fn(), end: vi.fn() };
      h.routes.get('GET /file')!({ query: { sessionId: id, path: file, delivery: page.files[0].cursor, sha256: page.files[0].sha256 } }, res);
      return res.writeHead.mock.calls[0]?.[0];
    };
    expect(download('report.md')).toBe(200);
    expect(download('draft.md')).toBe(404);
    for (let i = 0; i < 50; i++) await h.send(id, `later-${i}`);
    const latest = list({ params });
    expect(latest.files).toEqual([]);
    expect(list({ params, query: { before: latest.before } }).files).toEqual(page.files);
    h.routes.get('DELETE /sessions/:id')!({ params });
    expect(download('report.md')).toBe(404);
    expect(list({ params }).ok).toBe(false);
  });

  it('同名覆盖保留各次交付的字节；继续编辑复用本会话该版，拒绝伪造锚点、跨会话或混入上传', async () => {
    const id = 'private:versions';
    const inbound: string[] = [];
    const h = await setup(undefined, { dispatch: async event => {
      if (event.files) inbound.push(Buffer.from(event.files[0]!.data!).toString('utf8'));
      else await event.reply({ text: '文件', files: [{ file: path.join(root, '记录.md'), name: '记录.md' }],
        deliverables: [{ kind: 'markdown', path: '记录.md' }] });
      return { kind: 'handled' };
    } });
    const root = path.join(h.dir, 'workspaces', crypto.createHash('sha256').update(`web:${id}`).digest('hex').slice(0, 16));
    fs.mkdirSync(root, { recursive: true });
    const file = path.join(root, '记录.md');
    const send = h.routes.get('POST /send')!;
    const versions = ['最早一版', '同名更改'];
    for (const text of versions) {
      fs.writeFileSync(file, text);
      const sent = await send({ body: { sessionId: id, text } });
      expect(sent.replies[0].versions).toHaveLength(1);
      expect(JSON.stringify(sent)).not.toContain(root);
    }
    fs.writeFileSync(file, '尚未交付');
    const list = h.routes.get('GET /sessions/:id/deliveries')!({ params: { id } });
    expect(list.files).toHaveLength(2);
    const [latest, first] = list.files;
    expect(first.path).toBe(latest.path);
    expect(first.sha256).not.toBe(latest.sha256);
    const download = (item: { cursor: number; sha256: string; path: string }, sessionId = id) => {
      const res = Object.assign(fakeSseRes(), { end: vi.fn() });
      h.routes.get('GET /file')!({ query: { sessionId, path: item.path, delivery: item.cursor, sha256: item.sha256 } }, res);
      return res;
    };
    expect(download(first).end).toHaveBeenCalledWith(Buffer.from(versions[0]!));
    expect(download(latest).end).toHaveBeenCalledWith(Buffer.from(versions[1]!));
    expect(download(first).headers['Content-Disposition']).toContain(encodeURIComponent(first.path));
    expect(download(first).headers['X-Content-Type-Options']).toBe('nosniff');
    const user = historyPage(h, id).messages[0];
    const edit = (delivery: unknown, sessionId = id, extra = {}) => send({ body: { sessionId, requestId: 'edit-1', text: '继续改', files: [{ delivery, ...extra }] } });
    for (const forged of [{ ...first, cursor: user.cursor }, { ...first, sha256: latest.sha256 }, { ...first, path: file },
      { ...first, path: '../记录.md' }, { ...first, path: 'other.md' }, { ...first, sha256: undefined }]) {
      expect(download(forged).status).toBe(404);
      expect((await edit(forged)).ok).toBe(false);
    }
    const branch = h.routes.get('POST /sessions/:id/branch')!({ params: { id }, body: { cursor: user.cursor, atomId: user.atomId } });
    expect(download(first, branch.session.id).status).toBe(404);
    expect((await edit(first, branch.session.id)).ok).toBe(false);
    expect((await edit(first, id, { data: 'data:text/plain;base64,YQ==' })).ok).toBe(false);
    expect((await edit(first)).ok).toBe(true);
    expect(inbound).toEqual([versions[0]]);
    expect(fs.readFileSync(file, 'utf8')).toBe('尚未交付');
    const cache = path.join(h.dir, 'cache', 'ext-webchat');
    const snapshot = path.join(cache, fs.readdirSync(cache).find(name => name.endsWith(first.sha256))!);
    fs.writeFileSync(snapshot, '伪造内容');
    expect(download(first).status).toBe(404);
    fs.utimesSync(snapshot, new Date(0), new Date(0));
    cleanVersions(h.dir);
    expect(fs.existsSync(snapshot)).toBe(false);
    expect(download(first).status).toBe(404);
    expect(await edit(first)).toMatchObject({ duplicate: true });
    expect(inbound).toHaveLength(1);
    fs.writeFileSync(file, versions[0]!);
    expect(download(first).end).toHaveBeenCalledWith(Buffer.from(versions[0]!));
    expect(h.routes.get('DELETE /sessions/:id')!({ params: { id } }).ok).toBe(true);
    expect(fs.readdirSync(cache)).toEqual([]);
    expect(download(first).status).toBe(404);
  });

  it('无摘要的旧记录不能用当前同名原件冒充历史，软硬链接或隐藏段不建立可用版本', async () => {
    const id = 'private:legacy';
    const h = await setup(undefined, { dispatch: async event => {
      await event.reply({ text: '包含链接', files: ['alias.md', 'hard.md', '.private/test.md', 'nested/test.md'].map(file => ({ file })) });
      return { kind: 'handled' };
    } });
    await h.send(id, '已有会话');
    const root = path.join(h.dir, 'workspaces', crypto.createHash('sha256').update(`web:${id}`).digest('hex').slice(0, 16));
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'old.md'), '当前内容');
    const secret = path.join(h.dir, 'test.md');
    fs.writeFileSync(secret, '无权访问');
    fs.linkSync(secret, path.join(root, 'hard.md'));
    fs.symlinkSync(secret, path.join(root, 'alias.md'));
    fs.symlinkSync(h.dir, path.join(root, 'nested'), 'junction');
    const history = path.join(h.dir, 'plugin-data', 'ext-webchat', 'messages', `${Buffer.from(id).toString('base64url')}.jsonl`);
    fs.appendFileSync(history, `${JSON.stringify({ role: 'assistant', ts: '2026-01-01', text: '', atomId: 'old', files: [{ file: 'old.md' }] })}\n`);
    await h.routes.get('POST /send')!({ body: { sessionId: id, text: '测试' } });
    const { files } = h.routes.get('GET /sessions/:id/deliveries')!({ params: { id } });
    expect(files.map((item: { path: string }) => item.path)).toEqual(['alias.md', 'hard.md', 'nested/test.md', 'old.md']);
    for (const item of files) {
      expect(item).not.toHaveProperty('sha256');
      const res = Object.assign(fakeSseRes(), { end: vi.fn() });
      const sha256 = crypto.createHash('sha256').update('当前内容').digest('hex');
      h.routes.get('GET /file')!({ query: { path: item.path, sessionId: id, delivery: item.cursor, sha256 } }, res);
      expect(res.status).toBe(404);
    }
    expect(fs.existsSync(path.join(h.dir, 'cache', 'ext-webchat'))).toBe(false);
  });

  it('超出会话限额后只核验交付摘要，不保存更多副本；另一会话的同名同内容不能共用缓存', async () => {
    const h = await setup(undefined, { dispatch: async event => {
      await event.reply({ text: '交付', files: [{ file: 'x.md' }] });
      return { kind: 'handled' };
    } });
    const cache = path.join(h.dir, 'cache', 'ext-webchat');
    fs.mkdirSync(cache, { recursive: true });
    const scope = crypto.createHash('sha256').update('web:private:full').digest('hex');
    for (let i = 0; i < 128; i++) fs.writeFileSync(path.join(cache, `${scope}-${String(i).padStart(64, '0')}`), 'used');
    for (const id of ['private:other', 'private:full']) {
      const root = path.join(h.dir, 'workspaces', crypto.createHash('sha256').update(`web:${id}`).digest('hex').slice(0, 16));
      fs.mkdirSync(root, { recursive: true });
      const file = path.join(root, 'x.md');
      fs.writeFileSync(file, '原件');
      const result = await h.routes.get('POST /send')!({ body: { sessionId: id, text: '文件' } });
      const [version] = result.replies[0].versions;
      expect(version.archived).toBe(id === 'private:other');
      fs.writeFileSync(file, '已覆盖');
      const res = Object.assign(fakeSseRes(), { end: vi.fn() });
      h.routes.get('GET /file')!({ query: { sessionId: id, delivery: result.replies[0].cursor, path: 'x.md', sha256: version.sha256 } }, res);
      expect(res.status).toBe(id === 'private:other' ? 200 : 404);
    }
    expect(fs.readdirSync(cache)).toHaveLength(129);
    h.routes.get('DELETE /sessions/:id')!({ params: { id: 'private:full' } });
    expect(fs.readdirSync(cache)).toHaveLength(1);
  });

  it.each(['data', 'parent'])('软链根（%s）下真实绝对路径与配置路径交付同版，不跟随内部链接', async link => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-webchat-link-'));
    cleanups.push(() => fs.rmSync(temp, { recursive: true, force: true }));
    const real = path.join(temp, 'real', 'data');
    const alias = path.join(temp, 'alias');
    fs.mkdirSync(real, { recursive: true });
    fs.symlinkSync(link === 'data' ? real : path.dirname(real), alias, 'junction');
    const dataDir = link === 'data' ? alias : path.join(alias, 'data');
    const sessionId = 'private:linked';
    const scopeKey = `web:${sessionId}`;
    const root = workspaceDirOf(dataDir, scopeKey);
    fs.mkdirSync(root, { recursive: true });
    const report = path.join(root, 'report.md');
    fs.writeFileSync(report, '原版');
    const other = workspaceDirOf(dataDir, 'web:private:other');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'secret.md'), '另一会话');
    fs.symlinkSync(other, path.join(root, 'nested'), 'junction');
    const inline = spillToolOutput('工具原件', { dataDir, scopeKey, turnId: 'turn', callId: 'tool', maxChars: 1 });
    const hint = inline.match(/data\/cache\/tool-spill\/[\w.-]+\.txt/)![0];
    const spill = resolveToolSpill(dataDir, hint, scopeKey, 'turn')!;
    const configured = path.join(dataDir, 'cache', 'tool-spill', path.basename(spill));
    const h = await setup(dataDir, { dispatch: async event => {
      await event.reply({ text: '交付', files: [fs.realpathSync(report), configured,
        fs.realpathSync(path.join(other, 'secret.md')), path.join(fs.realpathSync(root), 'nested', 'secret.md')].map(file => ({ file })),
        deliverables: [{ path: spill, kind: 'code' }, { path: report, kind: 'markdown' }] });
      return { kind: 'handled' };
    } });
    const sent = await h.routes.get('POST /send')!({ body: { sessionId, text: '交稿' } });
    const reply = sent.replies[0];
    expect(reply.files).toEqual([{ file: 'report.md' }, { file: hint }, { file: 'nested/secret.md' }]);
    expect(reply.deliverables).toEqual([{ path: hint, kind: 'code' }, { path: 'report.md', kind: 'markdown' }]);
    expect(reply.versions).toMatchObject([{ path: hint, archived: false }, { path: 'report.md', archived: true }]);
    expect(historyPage(h, sessionId).messages.at(-1)).toMatchObject(reply);
    expect(JSON.stringify(reply)).not.toContain(temp);
    expect(resolveToolSpill(dataDir, spill, scopeKey, 'turn')).toBe(spill);
    expect(resolveToolSpill(dataDir, configured, scopeKey, 'turn')).toBe(spill);
    expect(resolveToolSpill(dataDir, spill, 'web:private:other')).toBeUndefined();
    expect(resolveToolSpill(dataDir, spill, scopeKey, 'other-turn')).toBeUndefined();
    const otherAlias = path.join(temp, 'spill-alias');
    fs.symlinkSync(path.dirname(spill), otherAlias, 'junction');
    expect(resolveToolSpill(dataDir, path.join(otherAlias, path.basename(spill)), scopeKey)).toBeUndefined();
    const download = ({ path, sha256 }: { path: string; sha256: string }) => {
      const res = Object.assign(fakeSseRes(), { end: vi.fn() });
      h.routes.get('GET /file')!({ query: { sessionId, path, delivery: reply.cursor, sha256 } }, res);
      return res;
    };
    const [tool, file] = reply.versions;
    fs.writeFileSync(report, '新版');
    expect(download(file).end).toHaveBeenCalledWith(Buffer.from('原版'));
    expect(download(tool).end).toHaveBeenCalledWith(Buffer.from('工具原件'));
    expect(download({ ...file, path: report }).status).toBe(404);
    fs.writeFileSync(spill, '工具改动');
    expect(download(tool).status).toBe(404);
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
    for (let i = 0; i < 240; i++) await h.send(sessionId, `later-${i}`);
    const file = h.routes.get('GET /file')!;
    const response = { ...fakeSseRes(), end: vi.fn() };
    const selection = { path: spill, delivery: result.replies[0].cursor, sha256: result.replies[0].versions[0].sha256 };
    file({ query: { ...selection, sessionId } }, response);
    expect(response.end).toHaveBeenCalledWith(Buffer.from('complete tool output'));
    const denied = fakeSseRes();
    file({ query: { ...selection, sessionId: 'private:other' } }, denied);
    expect(denied.status).toBe(404);
    expect(h.routes.get('GET /sessions/:id/deliveries')!({ params: { id: sessionId }, query: { before: selection.delivery } }).files).toEqual([]);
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

  it('replays the active turn only to a reconnecting SSE client and stops replay after done', async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    let progressEmitted = false;
    const h = await setup(undefined, {
      pipelineConfig: { displayReasoningText: true },
      dispatch: async (event) => {
        event.onProgress?.({ kind: 'reasoning', text: '先分析问题。' });
        event.onProgress?.({ kind: 'tool_start', tool: 'workspace_exec' });
        event.onProgress?.({ kind: 'delta', text: '正在生成' });
        progressEmitted = true;
        await held;
        event.onProgress?.({ kind: 'tool_end', tool: 'workspace_exec' });
        event.onProgress?.({ kind: 'delta', text: '完整回复' });
        await event.reply('正在生成完整回复');
        return { kind: 'handled' };
      },
    });
    const sessionId = 'private:resume';
    const first = openSse(h.routes, sessionId);
    const sending = h.routes.get('POST /send')!({ body: { sessionId, text: '开始' } }, {});
    await vi.waitFor(() => expect(progressEmitted).toBe(true));
    await flush();

    const resumed = openSse(h.routes, sessionId);
    const resumedFrames = resumed.res.frames.map((frame) => {
      const [event, data] = frame.trim().split('\n');
      return { event: event!.slice('event: '.length), data: JSON.parse(data!.slice('data: '.length)) };
    });
    expect(resumedFrames.map(({ event }) => event)).toEqual(['ready', 'resume']);
    expect(resumedFrames[1]!.data).toMatchObject({
      sessionId,
      active: true,
      text: '正在生成',
      reasoning: '先分析问题。',
      tools: ['workspace_exec'],
    });
    expect(resumedFrames[1]!.data.turnId).toEqual(expect.any(String));
    const activeTurnId = resumedFrames[1]!.data.turnId as string;
    expect(resumedFrames[0]!.data.turnId).toBe(activeTurnId);
    expect(resumedFrames[1]!.data.startedAt).toEqual(expect.any(Number));
    expect(resumedFrames[1]!.data.elapsedMs).toEqual(expect.any(Number));
    expect(resumedFrames[1]!.data.seq).toBeGreaterThanOrEqual(3);
    expect(first.res.frames.join('')).not.toContain('event: resume');
    expect(activeTurnIds(first.res)).toEqual([activeTurnId]);

    release();
    expect(await sending).toMatchObject({ ok: true });
    await flush();
    const liveFrames = resumed.res.frames.join('');
    expect(liveFrames).toContain('event: delta');
    expect(liveFrames).toContain('完整回复');
    expect(liveFrames).toContain('event: done');
    const assistantSaved = resumed.res.frames
      .filter((frame) => frame.startsWith('event: message_saved'))
      .map((frame) => JSON.parse(frame.split('\n')[1]!.slice('data: '.length)) as {
        turnId?: string;
        message: { role: string };
      })
      .find(({ message }) => message.role === 'assistant');
    expect(assistantSaved).toMatchObject({ turnId: activeTurnId, message: { role: 'assistant' } });

    const afterDone = openSse(h.routes, sessionId);
    const afterDoneFrames = parseSseFrames(afterDone.res);
    expect(afterDoneFrames.map(({ event }) => event)).toEqual(['ready', 'state']);
    expect(afterDoneFrames[0]!.data.turnId).toBeUndefined();
    expect(afterDoneFrames[1]!.data).toEqual({ sessionId, active: false });

    for (const stream of [first, resumed, afterDone]) stream.close();
    await Promise.all([first.pending, resumed.pending, afterDone.pending]);
  });

  it('filters suppressed reasoning and tool details out of a resumed snapshot', async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    let progressEmitted = false;
    const liveConfig: Record<string, unknown> = {
      displayReasoningText: true,
      showToolUseStatus: true,
    };
    const h = await setup(undefined, {
      pipelineConfig: liveConfig,
      dispatch: async (event) => {
        event.onProgress?.({ kind: 'reasoning', text: '暂存思考' });
        event.onProgress?.({ kind: 'tool_start', tool: 'workspace_exec' });
        event.onProgress?.({ kind: 'delta', text: '处理中' });
        progressEmitted = true;
        await held;
        return { kind: 'handled' };
      },
    });
    const sessionId = 'private:resume-filter';
    const sending = h.routes.get('POST /send')!({ body: { sessionId, text: '开始' } }, {});
    await vi.waitFor(() => expect(progressEmitted).toBe(true));

    liveConfig.displayReasoningText = false;
    liveConfig.showToolUseStatus = false;
    const stream = openSse(h.routes, sessionId);
    const resumeFrame = stream.res.frames.find((frame) => frame.startsWith('event: resume'));
    expect(resumeFrame).toBeTruthy();
    const resume = JSON.parse(resumeFrame!.split('\n')[1]!.slice('data: '.length)) as {
      reasoning: string;
      tools: string[];
    };
    expect(resume.reasoning).toBe('');
    expect(resume.tools).toEqual([]);

    release();
    await sending;
    stream.close();
    await stream.pending;
  });

  it.each([
    {
      label: 'browser WebM with codecs parameters',
      kind: 'webm',
      mime: 'audio/webm',
      dataMime: 'audio/webm;codecs=opus',
      filename: 'voice clip.webm',
      expectedFilename: 'voice_clip.webm',
    },
    {
      label: 'Ogg with codecs parameters',
      kind: 'ogg',
      mime: 'audio/ogg',
      dataMime: 'audio/ogg;codecs=opus',
      expectedFilename: 'recording.ogg',
    },
    {
      label: 'WAV',
      kind: 'wav',
      mime: 'audio/wav',
      dataMime: 'audio/wav',
      expectedFilename: 'recording.wav',
    },
    {
      label: 'MP4',
      kind: 'mp4',
      mime: 'audio/mp4',
      dataMime: 'audio/mp4',
      expectedFilename: 'recording.m4a',
    },
    {
      label: 'M4A',
      kind: 'mp4',
      mime: 'audio/x-m4a',
      dataMime: 'audio/x-m4a',
      expectedFilename: 'recording.m4a',
    },
    {
      label: 'MP3',
      kind: 'mp3',
      mime: 'audio/mpeg',
      dataMime: 'audio/mpeg',
      expectedFilename: 'recording.mp3',
    },
  ] satisfies Array<{
    label: string;
    kind: AudioFixtureKind;
    mime: string;
    dataMime: string;
    filename?: string;
    expectedFilename: string;
  }>)('transcribes valid $label recordings and returns the draft text', async ({
    kind,
    mime,
    dataMime,
    filename,
    expectedFilename,
  }) => {
    const h = await setup();
    const bytes = audioFixture(kind);
    const transcribe = vi.fn(async (_request: {
      audio: Uint8Array;
      mimeType: string;
      filename: string;
      timeoutMs: number;
    }) => ({
      text: '帮我把这段录音整理成待办',
      language: 'zh',
      model: 'asr/default',
    }));
    h.ctx.provide('llm', { transcribe } as never);
    const result = await h.routes.get('POST /transcribe')!({
      body: {
        audio: `data:${dataMime};base64,${bytes.toString('base64')}`,
        ...(filename ? { filename } : {}),
      },
    }, {});

    expect(result).toMatchObject({
      ok: true,
      text: '帮我把这段录音整理成待办',
      language: 'zh',
      model: 'asr/default',
    });
    expect(transcribe).toHaveBeenCalledWith({
      audio: expect.any(Uint8Array),
      mimeType: mime,
      filename: expectedFilename,
      timeoutMs: 60_000,
    });
    const request = transcribe.mock.calls[0]![0];
    expect(Buffer.from(request.audio)).toEqual(bytes);
  });

  it.each([
    { label: 'WebM bytes declared as Ogg', kind: 'webm', dataMime: 'audio/ogg', filename: 'voice.ogg' },
    { label: 'Ogg bytes declared as WebM', kind: 'ogg', dataMime: 'audio/webm', filename: 'voice.webm' },
    { label: 'WAV bytes declared as MP4', kind: 'wav', dataMime: 'audio/mp4', filename: 'voice.m4a' },
    { label: 'MP4 bytes declared as WAV', kind: 'mp4', dataMime: 'audio/wav', filename: 'voice.wav' },
    { label: 'MP3 bytes declared as Ogg', kind: 'mp3', dataMime: 'audio/ogg', filename: 'voice.ogg' },
  ] satisfies Array<{ label: string; kind: AudioFixtureKind; dataMime: string; filename: string }>)(
    'rejects $label before calling ASR',
    async ({ kind, dataMime, filename }) => {
      const h = await setup();
      const transcribe = vi.fn();
      h.ctx.provide('llm', { transcribe } as never);
      const bytes = audioFixture(kind);
      const result = await h.routes.get('POST /transcribe')!({
        body: {
          audio: `data:${dataMime};base64,${bytes.toString('base64')}`,
          filename,
        },
      }, {});
      expect(result).toEqual({ ok: false, error: '录音格式不正确，请重新录制。' });
      expect(transcribe).not.toHaveBeenCalled();
    },
  );

  it('returns friendly ASR configuration guidance without leaking upstream errors', async () => {
    const h = await setup();
    h.ctx.provide('llm', {
      transcribe: vi.fn(async () => {
        throw Object.assign(new Error('upstream secret sk-test-key'), {
          code: 'ERR_LLM_ASR_NOT_CONFIGURED',
        });
      }),
    } as never);
    const bytes = audioFixture('wav');
    const result = await h.routes.get('POST /transcribe')!({
      body: { audio: `data:audio/wav;base64,${bytes.toString('base64')}` },
    }, {});
    expect(result).toMatchObject({ ok: false });
    expect(String(result.error)).toContain('语音转写尚未配置');
    expect(String(result.error)).not.toMatch(/sk-test-key|upstream secret/i);
  });

  it('returns the same friendly guidance when the llm service is absent', async () => {
    const h = await setup();
    const bytes = audioFixture('wav');
    const result = await h.routes.get('POST /transcribe')!({
      body: { audio: `data:audio/wav;base64,${bytes.toString('base64')}` },
    }, {});
    expect(result).toMatchObject({ ok: false });
    expect(String(result.error)).toContain('语音转写尚未配置');
  });

  it('rejects oversized recordings before calling ASR', async () => {
    const h = await setup();
    const transcribe = vi.fn();
    h.ctx.provide('llm', { transcribe } as never);
    const oversized = Buffer.alloc(5 * 1024 * 1024 + 1);
    const result = await h.routes.get('POST /transcribe')!({
      body: { audio: `data:audio/ogg;base64,${oversized.toString('base64')}` },
    }, {});
    expect(result).toMatchObject({ ok: false });
    expect(String(result.error)).toContain('5MB');
    expect(transcribe).not.toHaveBeenCalled();
  });

  it('rejects transcription when WebUI runs without authentication', async () => {
    const h = await setup(undefined, { authDisabled: true });
    const transcribe = vi.fn();
    h.ctx.provide('llm', { transcribe } as never);
    const result = await h.routes.get('POST /transcribe')!({
      body: { audio: `data:audio/mpeg;base64,${Buffer.from('voice').toString('base64')}` },
    }, {});
    expect(result).toMatchObject({ ok: false });
    expect(String(result.error)).toContain('无鉴权模式');
    expect(transcribe).not.toHaveBeenCalled();
  });

});

/**
 * 原生 WebChatView 静态门禁：会话加载/发送/SSE 兜底/文件下载与沙箱进度是前端主路径。
 * 没有 headless 浏览器常驻 CI，这里锁住关键钩子，防止回退成只有 iframe 或纯文本。
 */
describe('WebChatView live-render wiring (static gate)', () => {
  const source = ['WebChatView.tsx', 'webchat/MessageAttachments.tsx', 'webchat/useRecording.ts', 'webchat/HistorySearch.tsx', 'webchat/history.ts', 'webchat/receipts.ts', 'webchat/deliveries.ts']
    .map((file) => fs.readFileSync(path.resolve('web/src/views', file), 'utf8')).join('\n');

  it('loads sessions and sends messages through the extension API', () => {
    expect(source).toContain('/sessions?limit=100&offset=');
    expect(source).toContain('const targetSessionId = activeId || `${chatType}:${Array.from(crypto.getRandomValues');
    expect(source).toContain('connectSse(targetSessionId)');
    expect(source).toContain('sessionId: targetSessionId');
    expect(source).toContain('fetch(`${src}&cursor=${cursor}`');
    expect(source).toContain('/messages${end');
    expect(source).toContain('/search`');
    expect(source).toContain('/branch`');
    expect(source).toContain('/send');
    expect(source).toContain('isAtBot: true');
    expect(source).toContain('loadSessions');
  });

  it('renders workspace file attachments through the authenticated file endpoint', () => {
    expect(source).toContain('files');
    expect(source).toContain('/file?');
    expect(source).toContain('authHeaders()');
    expect(source).toContain('URL.createObjectURL');
    expect(source).toContain('delivery: String(ref.cursor), sha256: ref.sha256');
    expect(source).toContain('JSON.stringify([sessionId, cursor, version.path, version.sha256])');
    expect(source).toContain('downloading.has(downloadKey(activeId, message.cursor, version))');
    expect(source).toContain('disabled={!downloadable || busy}');
    expect(source).toContain("${busy ? '正在准备下载…' : '下载此版'} · ${version.sha256.slice(0, 8)}");
    expect(source).toContain('继续编辑此版');
    const drawer = fs.readFileSync('web/src/components/ArtifactDrawer.tsx', 'utf8');
    expect(drawer).toContain('loadDelivery(sessionId, { cursor, path: deliveryPath, sha256 }, signal)');
    expect(drawer).toContain('downloadDelivery(sessionId, item.delivery');
    expect(drawer).not.toContain('/ext-webchat/file?');
  });

  it('只在确认原请求后清掉草稿，重试前先按原编号只读核对', () => {
    const send = source.slice(source.indexOf('  const send = async'), source.indexOf('  const activeSession ='));
    expect(send).toContain('const attempt: SendAttempt = retry ??');
    expect(send).toMatch(/retry && await check\(\)[\s\S]*?api<Receipt>\('POST'/);
    expect(send).not.toMatch(/setDraft\(''\)|setPendingFiles\(\[\]\)|setQuotedMessage\(null\)/);
    expect(source).toMatch(/!matchesReceipt\(attempt, id, message\)\) return;[\s\S]*?setPendingFiles\(\[\]\);\s+setQuotedMessage\(null\)/);
    expect(source).toContain('data-config-dirty={unconfirmed || hasDraft}');
    expect(source).toContain('核对并重试');
    expect(source).toContain('仅表示服务器保存了消息，不代表任务成功');
  });

  it('按完整 UTF-8 请求体判断超限，在锁定草稿或连接 SSE 前停止；413 仍先核对原请求', () => {
    const send = source.slice(source.indexOf('  const send = async'), source.indexOf('  const activeSession ='));
    const route = fs.readFileSync('plugins/ext-webchat/index.ts', 'utf8');
    expect(route).toContain('maxBodyBytes: 32 * 1024 * 1024');
    expect(source).toContain('const MAX_SEND_BODY_BYTES = 32 * 1024 * 1024');
    expect(send).toMatch(/new Blob\(\[JSON\.stringify\(attempt\)\]\)\.size > MAX_SEND_BODY_BYTES[\s\S]*?OVERSIZE_NOTICE[\s\S]*?return;[\s\S]*?pendingRef\.current = attempt;[\s\S]*?connectSse\(targetSessionId\)/);
    expect(send).toMatch(/if \(await check\(\)\) return;[\s\S]*?err\.status === 413 && pendingRef\.current === attempt[\s\S]*?unlock\(\);[\s\S]*?OVERSIZE_NOTICE/);
    expect(source).toContain('请分批上传附件或缩短正文后再发送');
    // 两份 12 MiB 的附件编码后正好 32 MiB，还没算请求字段、data URL 前缀、正文和引用。
    const attempt: SendAttempt = { sessionId: 'private:s', requestId: 'r', chatType: 'private', isAtBot: true,
      text: '请比较两份报告', files: ['a.txt', 'b.txt'].map(name => ({ name, data: 'data:text/plain;base64,' })) };
    const body = JSON.stringify(attempt);
    expect(new Blob([body]).size).toBe(Buffer.byteLength(body));
    expect(new Blob([body]).size + 2 * (12 * 1024 * 1024 / 3 * 4)).toBeGreaterThan(32 * 1024 * 1024);
  });

  it('建分支回包前若已起草、录音或发信，只刷新列表，不自动切换清空当前输入', () => {
    const branch = source.slice(source.indexOf('  const branch = async'), source.indexOf('  const resetComposer ='));
    expect(source).toContain('const hasDraft = !!draft || !!pendingFiles.length || !!quotedMessage || readingFiles');
    expect(source).toContain('composerBusyRef.current = hasDraft || recording || transcribing');
    expect(branch).toMatch(/await api[\s\S]*?if \(pendingRef\.current \|\| composerBusyRef\.current\) \{[\s\S]*?loadSessions\(undefined, 0, true\);[\s\S]*?return;[\s\S]*?selectSession\(result\.session\)/);
  });

  it('只显示工具与沙箱的等待进度，不凭关键词、计时器或工具结束事件断言成功', () => {
    expect(source).toContain('SANDBOX_HINTS');
    expect(source).toContain('正在等待回复或产物');
    expect(source).toContain('调用结束');
    expect(source).not.toMatch(/✓|隔离容器就绪|已存入当前会话工作区/);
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
    expect(savedHandler).toContain('payload.turnId');
    expect(savedHandler).toContain('setStreaming(EMPTY_STREAM)');
    expect(savedHandler).not.toContain('setSending(false)');
    expect(source).toMatch(/if \(event === 'done' \|\| event === 'failed'\) \{[\s\S]*setSending\(false\)[\s\S]*setStreaming\(EMPTY_STREAM\)/);
    const sendHandler = source.slice(source.indexOf('  const send = async'), source.indexOf('  const activeSession ='));
    expect(sendHandler).toMatch(/mergeSavedMessages\(current, saved\)[\s\S]*if \(!data\.ok\)/);
  });

  it('resumes an active turn snapshot and ignores duplicate stream sequence numbers', () => {
    expect(source).toContain("if (event === 'resume' || event === 'state')");
    expect(source).toContain('streamSeqRef.current');
    expect(source).toContain('if (seq <= streamSeqRef.current) return');
    expect(source).toContain('setStartedAt(startedAt)');
    expect(source).toContain('setSending(true)');
    expect(source).toContain('while (!ac.signal.aborted)');
    expect(source).toContain('reconnectAttempt += 1');
    expect(source).toContain('function abortableDelay');
    expect(source).toContain('function waitForReadyOrAbort');
    expect(source).toContain('return waitForReadyOrAbort(ready, ac.signal, 2500)');
    const readyHandler = source.match(/if \(event === 'ready'\) \{[\s\S]*?\n        \}/)?.[0];
    expect(readyHandler).toContain('resolveReady(true)');
    expect(readyHandler).toContain('void loadSessions(sessionId)');
    expect(readyHandler).not.toContain('reconnected');
    expect(source).toContain('provisionalIdRef.current = targetSessionId;');
    expect(source).toMatch(/provisionalIdRef\.current === target\) \{[\s\S]*?if \(!next\.some\(item => item\.id === target\)\) return;[\s\S]*?void loadHistory\(target\)/);
  });

  it('ties abort and terminal handling to the active session and turn', () => {
    const abortHandler = source.slice(
      source.indexOf('  const abortActiveTurn = async'),
      source.indexOf('  const confirmDeleteSession = async'),
    );
    expect(abortHandler).toContain('const turnId = streamTurnRef.current');
    expect(abortHandler).toContain('if (!sid || !turnId || aborting) return');
    expect(abortHandler).toContain('{ turnId }');
    expect(abortHandler).toContain('if (result.aborted !== true)');
    expect(abortHandler).toContain('if (activeIdRef.current !== sid) return');
    expect(abortHandler).toContain('if (turnId ? streamTurnRef.current !== turnId : Boolean(streamTurnRef.current)) return');
    expect(abortHandler).toContain('if (activeIdRef.current === sid) setAborting(false)');
    expect(source).toMatch(
      /if \(event === 'done' \|\| event === 'failed'\) \{[\s\S]*if \(streamTurnRef\.current && turnId !== streamTurnRef\.current\) return/,
    );
    expect(source).toContain("if (payload.active === false)");
    expect(source).toContain('disabled={aborting || !streamTurnRef.current}');
  });

  it('keeps live turn state across selected-session clicks and cross-session POST completions', () => {
    expect(source).toContain('if (session.id === activeIdRef.current) return;');
    expect(source).toContain('sendInFlightRef.current.has(sessionId)');
    expect(source).toContain('sendInFlightRef.current.has(targetSessionId)');
    expect(source).toContain('const waitingReceipt = !sending && inFlight.has(activeId)');
    expect(source).toContain('disabled={authDisabled || waitingReceipt ||');
    expect(source).toContain('正在等待上一条消息的回执，当前草稿尚未发送。');
    expect(source).toMatch(
      /sendInFlightRef\.current\.delete\(targetSessionId\);\s+setInFlight\(new Set\(sendInFlightRef\.current\)\);\s+if \(activeIdRef\.current !== targetSessionId\) return;/,
    );
  });

  it('records microphone audio, transcribes it, and fills the draft without sending', () => {
    expect(source).toContain('navigator.mediaDevices.getUserMedia');
    expect(source).toContain('new MediaRecorder');
    expect(source).toContain('/transcribe');
    expect(source).toContain('setDraft((current)');
    expect(source).toContain('getTracks().forEach((track) => track.stop())');
    expect(source).toContain('recordingCancelledRef.current = true');
  });

  it('uses one mutually exclusive right-panel state and only opens artifacts when available', () => {
    expect(source).toContain("type WebChatPanel = 'artifacts' | 'plugin' | null");
    expect(source).toContain("const [activePanel, setActivePanel] = React.useState<WebChatPanel>(null)");
    expect(source).not.toContain('drawerOpen');
    expect(source).toContain("setActivePanel('artifacts')");
    expect(source).toContain("open={activePanel === 'artifacts'}");
  });

});
