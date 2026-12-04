import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from '../src/contracts.ts';
import * as loggingPlugin from '../src/plugins/logging/index.ts';

/**
 * `ctx.logs`：每插件隔离 logger。
 *
 * 约束：
 * 1. 输出带 `[plugin:<name>]` 前缀，便于在容器日志与控制台日志流里定位来源；
 * 2. 级别可按插件单独设置并持久化（`data/log-levels.json`），调试一个插件不用全局降级；
 * 3. 统一经 `log/entry` 事件出口，WebUI 可订阅并按插件过滤。
 */
describe('ctx.logs (per-plugin logger)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function setup(config: loggingPlugin.LoggingPluginConfig = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-logging-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const ctx = new Context();
    const entries: { level: string; plugin: string; message: string }[] = [];
    ctx.on('log/entry', (entry) => entries.push(entry as never));
    await ctx.plugin(loggingPlugin, { dataDir: dir, ...config });
    cleanups.push(() => ctx.root.fiber.dispose());
    return { ctx, dir, entries };
  }

  it('prefixes messages with the plugin name and forwards to the log/entry event', async () => {
    const { ctx, entries } = await setup();
    const logger = ctx.logs.forPlugin('ext-demo');
    logger.info('hello', { a: 1 });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ level: 'info', plugin: 'ext-demo' });
    expect(entries[0]?.message).toBe('[plugin:ext-demo] hello {"a":1}');
  });

  it('redacts bearer keys, API keys, secret fields, and URL query tokens in every sink', async () => {
    const { ctx, dir } = await setup();
    const raw = [
      'Authorization: Bearer abc.def-123',
      'apiKey=sk-live-123456',
      'password="hunter2"',
      '{"access_token":"json-secret"}',
      'https://example.test/cb?token=query-secret&safe=1',
    ].join(' ');
    expect(loggingPlugin.redactLogText(raw)).toBe(
      'Authorization: [REDACTED] [REDACTED] apiKey=[REDACTED] password="[REDACTED]" ' +
        '{"access_token":"[REDACTED]"} https://example.test/cb?token=[REDACTED]&safe=1',
    );
    ctx.logs.forPlugin('ext-demo').warn(raw);
    const now = new Date();
    const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const file = path.join(dir, 'logs', `kenshio-${day}.jsonl`);
    const serialized = fs.readFileSync(file, 'utf8');
    for (const secret of ['abc.def-123', 'sk-live-123456', 'hunter2', 'json-secret', 'query-secret']) {
      expect(serialized).not.toContain(secret);
    }
    expect(serialized).toContain('[plugin:ext-demo]');
  });

  it('reloads persisted logs after a restart and keeps the original plugin prefix', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-logging-restart-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const first = new Context();
    await first.plugin(loggingPlugin, { dataDir: dir });
    first.logs.forPlugin('ext-before-crash').info('survives restart', { turn: 2 });
    await first.root.fiber.dispose();

    const second = new Context();
    await second.plugin(loggingPlugin, { dataDir: dir });
    cleanups.push(() => second.root.fiber.dispose());
    const history = (second.logs as typeof second.logs & { readRecentLogs(limit: number): Array<{ ts: string; level: string; plugin?: string; message: string }> }).readRecentLogs(10);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      level: 'info',
      plugin: 'ext-before-crash',
      message: '[plugin:ext-before-crash] survives restart {"turn":2}',
    });
    expect(Number.isNaN(Date.parse(history[0]!.ts))).toBe(false);
  });

  it('rotates a daily file before appending past 10MB and removes logs older than 14 days', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-logging-rotate-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const logDir = path.join(dir, 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const oldFile = path.join(logDir, 'kenshio-2000-01-01.jsonl');
    fs.writeFileSync(oldFile, '{"ts":"2000-01-01T00:00:00.000Z","level":"info","message":"old"}\n');
    const day = (() => {
      const now = new Date();
      return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    })();
    const active = path.join(logDir, `kenshio-${day}.jsonl`);
    fs.writeFileSync(active, Buffer.alloc(10 * 1024 * 1024 + 1, 0x20));

    const ctx = new Context();
    await ctx.plugin(loggingPlugin, { dataDir: dir });
    cleanups.push(() => ctx.root.fiber.dispose());
    expect(fs.existsSync(oldFile)).toBe(false);
    ctx.logs.forPlugin('ext-demo').info('after rotation');
    expect(fs.existsSync(active)).toBe(true);
    expect(fs.existsSync(path.join(logDir, `kenshio-${day}.1.jsonl`))).toBe(true);
    const history = (ctx.logs as typeof ctx.logs & { readRecentLogs(limit: number): Array<{ message: string }> }).readRecentLogs(10);
    expect(history.at(-1)?.message).toBe('[plugin:ext-demo] after rotation');
  });

  it('configures the optional rotated file sink at runtime and stays inside dataDir', async () => {
    const { ctx, dir } = await setup();
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      ctx.logs.updateConfig({
        defaultLevel: 'debug',
        logFileEnable: true,
        logFilePath: 'custom/app.log',
        logFileMaxMb: 1,
      });
      expect(ctx.logs.defaultLevel).toBe('debug');

      const appLog = path.join(dir, 'custom', 'app.log');
      ctx.logs.forPlugin('ext-sink').debug('x'.repeat(1024 * 1024 + 32));
      expect(fs.statSync(appLog).size).toBeGreaterThan(1024 * 1024);
      ctx.logs.forPlugin('ext-sink').info('after rotation');

      expect(fs.existsSync(`${appLog}.1`)).toBe(true);
      expect(fs.readFileSync(appLog, 'utf8')).toContain('after rotation');

      const outside = path.join(dir, '..', 'escape.log');
      const outsideExisted = fs.existsSync(outside);
      ctx.logs.updateConfig({ logFilePath: '../escape.log' });
      ctx.logs.forPlugin('ext-sink').info('must not escape');
      expect(fs.existsSync(outside)).toBe(outsideExisted);
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps file logging disabled by default with the documented path and size', async () => {
    const { ctx, dir } = await setup();
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(loggingPlugin.schema.fields.logFileEnable?.default).toBe(false);
      expect(loggingPlugin.schema.fields.logFilePath?.default).toBe('logs/kenshio.log');
      expect(loggingPlugin.schema.fields.logFileMaxMb?.default).toBe(20);
      ctx.logs.forPlugin('ext-sink').info('daily only');
      expect(fs.existsSync(path.join(dir, 'logs', 'kenshio.log'))).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('prefixes terminal output with an ISO timestamp and level', async () => {
    const { ctx } = await setup();
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      ctx.logs.forPlugin('ext-demo').info('timestamped');
      expect(spy).toHaveBeenCalledWith(
        expect.stringMatching(/^\[\d{4}-\d{2}-\d{2}T[^\]]+Z\] \[INFO\] \[plugin:ext-demo\] timestamped$/),
      );
    } finally {
      spy.mockRestore();
    }
  });

  it('only warns and never throws when the log file cannot be written', async () => {
    const { ctx, dir } = await setup();
    const logDir = path.join(dir, 'logs');
    fs.rmSync(logDir, { recursive: true, force: true });
    fs.writeFileSync(logDir, 'not-a-directory');
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(() => ctx.logs.forPlugin('ext-demo').info('still alive')).not.toThrow();
      expect(spy).toHaveBeenCalledWith(expect.stringContaining('写入日志文件失败'));
    } finally {
      spy.mockRestore();
    }
  });

  it('filters by level and honors per-plugin overrides persisted to disk', async () => {
    const { ctx, dir, entries } = await setup({ defaultLevel: 'info' });
    const demo = ctx.logs.forPlugin('ext-demo');
    demo.debug('hidden');
    expect(entries).toHaveLength(0);

    ctx.logs.setLevel('ext-demo', 'debug');
    expect(ctx.logs.forPlugin('ext-demo').level).toBe('debug');
    demo.debug('visible');
    expect(entries).toHaveLength(1);

    // 级别写入 log-levels.json，重启后仍然生效
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'log-levels.json'), 'utf8'));
    expect(saved['ext-demo']).toBe('debug');

    // 其他插件不受影响；恢复默认后再次过滤
    expect(ctx.logs.forPlugin('ext-other').level).toBe('info');
    ctx.logs.setLevel('ext-demo', null);
    demo.debug('hidden-again');
    expect(entries).toHaveLength(1);
  });

  it('keeps a failing log listener from breaking plugin business code', async () => {
    const { ctx } = await setup();
    ctx.on('log/entry', () => {
      throw new Error('listener boom');
    });
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(() => ctx.logs.forPlugin('ext-demo').info('still works')).not.toThrow();
    } finally {
      spy.mockRestore();
    }
  });

  it('normalizes missing/garbage plugin names instead of throwing', async () => {
    const { ctx, entries } = await setup();
    ctx.logs.forPlugin('').warn('anon');
    ctx.logs.forPlugin(undefined as unknown as string).error('anon2');
    expect(entries.map((e) => e.plugin)).toEqual(['anonymous', 'anonymous']);
  });
});
