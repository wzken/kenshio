import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from '../../src/contracts.ts';
import * as manager from '../../src/plugins/webui/plugin-manager.ts';

describe('plugin manager copy ownership', () => {
  const dirs: string[] = [];
  afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true }); });

  it('only releases copies it created, even on startup and same-ID reload', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-copy-clean-'));
    dirs.push(rootDir);
    const root = path.join(rootDir, 'plugins');
    const old = path.join(root, '.copy-ext-real-1');
    const fresh = path.join(root, '.copy-ext-fresh-2');
    const real = path.join(root, 'ext-real');
    for (const dir of [old, fresh, real]) fs.mkdirSync(dir, { recursive: true });
    const now = Date.now();
    fs.utimesSync(old, new Date(now - 600_000), new Date(now - 600_000));
    fs.utimesSync(fresh, new Date(now), new Date(now));
    fs.writeFileSync(path.join(real, 'index.ts'), 'export function apply() {}');
    const ctx = new Context();
    await ctx.plugin(manager, { rootDir, dataDir: path.join(rootDir, 'data') });
    await ctx.pluginManager.loadAllUserPlugins();
    await ctx.pluginManager.reload('ext-real');
    expect(fs.readdirSync(root)).toHaveLength(4);
    await ctx.fiber.dispose();
    expect(fs.readdirSync(root)).toHaveLength(3);
    expect(fs.existsSync(old)).toBe(true);
    expect(fs.existsSync(fresh)).toBe(true);
    expect(fs.existsSync(real)).toBe(true);
  });
});
