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
