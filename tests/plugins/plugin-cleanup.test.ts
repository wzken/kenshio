import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupLegacyCopyDirs } from '../../src/plugins/webui/plugin-cleanup.ts';

describe('plugin manager legacy .copy-* cleanup', () => {
  const dirs: string[] = [];
  afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true }); });

  it('removes stale copies, keeps fresh copies and normal plugin directories', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-copy-clean-'));
    dirs.push(root);
    const old = path.join(root, '.copy-ext-old-1');
    const fresh = path.join(root, '.copy-ext-fresh-2');
    const real = path.join(root, 'ext-real');
    for (const dir of [old, fresh, real]) fs.mkdirSync(dir, { recursive: true });
    const now = Date.now();
    fs.utimesSync(old, new Date(now - 120_000), new Date(now - 120_000));
    fs.utimesSync(fresh, new Date(now), new Date(now));
    expect(cleanupLegacyCopyDirs(root, { now })).toBe(1);
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
    expect(fs.existsSync(real)).toBe(true);
  });
});
