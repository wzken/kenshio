import { describe, expect, it, vi } from 'vitest';
import { Context, PluginState, Service } from '../src/host/context.ts';
import { definePlugin, mountPackage, packageFields } from '../src/host/modules.ts';
import { bundles } from '../src/shared/bundles.ts';
import { listPluginTargets } from '../src/runtime/plugin-targets.ts';
import path from 'node:path';

class Example extends Service {
  constructor(ctx: Context) { super(ctx, 'example'); }
  subscribe(fn: () => void) { this.ctx.on('bot/session-reset', fn); }
}

describe('native host scopes', () => {
  it('keeps partially initialized services private and rolls them back when startup fails', async () => {
    const root = new Context();
    const gate = Promise.withResolvers<void>();
    const handle = root.plugin(async child => {
      child.provide('staged', 'private');
      expect(child.get('staged')).toBe('private');
      await gate.promise;
      throw new Error('startup error');
    });
    expect(root.get('staged')).toBeUndefined();
    const dependent = vi.fn();
    await root.inject(['staged'], dependent);
    gate.resolve();
    await expect(Promise.resolve(handle)).rejects.toThrow('startup error');
    expect(dependent).not.toHaveBeenCalled();
    expect(root.get('staged')).toBeUndefined();
    await root.fiber.dispose();
  });

  it('keeps late injection scoped to its owner across provider replacement', async () => {
    const ctx = new Context();
    const listener = vi.fn();
    const plugin = await ctx.plugin({ name: 'late', inject: ['example'], apply(child) {
      (child.get('example') as Example).subscribe(listener);
    } });
    expect(plugin.state).toBe(PluginState.pending);
    const first = await ctx.plugin(Example);
    expect(plugin.state).toBe(PluginState.active);
    ctx.emit('bot/session-reset', 'one');
    await first.dispose();
    expect(plugin.state).toBe(PluginState.pending);
    ctx.emit('bot/session-reset', 'two');
    await ctx.plugin(Example);
    ctx.emit('bot/session-reset', 'three');
    await plugin.dispose();
    ctx.emit('bot/session-reset', 'four');
    expect(listener.mock.calls).toEqual([['one'], ['three']]);
    await ctx.fiber.dispose();
    expect(ctx.registry.size).toBe(0);
  });

  it('joins in-flight setup before disposal and invokes an asynchronous disposer just once', async () => {
    const ctx = new Context();
    const setup = Promise.withResolvers<void>();
    const release = vi.fn(async () => {});
    const handle = ctx.plugin(async () => { await setup.promise; return release; });
    const closed = handle.dispose();
    expect(release).not.toHaveBeenCalled();
    setup.resolve();
    await Promise.all([closed, handle.dispose()]);
    expect(release).toHaveBeenCalledOnce();
    expect(handle.state).toBe(PluginState.disposed);
    expect(ctx.registry.size).toBe(0);
    await ctx.fiber.dispose();
  });

  it('releases a partially mounted package when a later member fails', async () => {
    const ctx = new Context();
    const onMessage = vi.fn();
    const a = definePlugin('one', [], (child: Context) => { child.on('bot/session-reset', onMessage); });
    const b = definePlugin('two', [], () => { throw new Error('member failed'); });
    const failed = ctx.plugin((child: Context) => mountPackage(child, [a, b], {}));
    await expect(Promise.resolve(failed)).rejects.toThrow('member failed');
    expect(ctx.events.dispatch('parallel', ['bot/session-reset'])).toHaveLength(0);
    await failed.dispose();
    expect(ctx.registry.size).toBe(0);
    await ctx.fiber.dispose();
  });

  it('isolates settings and lets a package opt out of one member without renaming the other', async () => {
    const ctx = new Context();
    const seen: unknown[] = [];
    const members = ['left', 'right'].map(id => ({
      ...definePlugin(id, [], (child: Context, config: Record<string, unknown>) => { seen.push([child.fiber.name, config.level]); }),
      schema: { title: id, fields: { level: { type: 'number' as const, label: 'level', default: 1 } } },
    }));
    expect(Object.keys(packageFields(members))).toEqual(['left__active','left__level','right__active','right__level']);
    await mountPackage(ctx, members, { left__active: false, left__level: 8, right__level: 3 });
    expect(seen).toEqual([['right', 3]]);
    await expect(mountPackage(ctx, members, {})).rejects.toThrow(/重复装配/);
    await ctx.fiber.dispose();
  });

  it('assigns every shipped extension to exactly one distribution package', () => {
    const targets = listPluginTargets(path.resolve(import.meta.dirname, '../plugins'));
    const ids = bundles.flatMap(group => group.modules);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.sort()).toEqual(targets.map(target => target.id).sort());
  });
});
