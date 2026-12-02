import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeJsonAtomic } from '../src/plugin-kit.ts';

describe('plugin-kit writeJsonAtomic (crash-safe plugin data writes)', () => {
  const dirs: string[] = [];
  const makeDir = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-plugin-kit-'));
    dirs.push(dir);
    return dir;
  };
  const tmpLeftovers = (dir: string) => fs.readdirSync(dir).filter((name) => name.includes('.tmp'));

  afterEach(() => {
    while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it('creates nested directories and writes formatted JSON with a trailing newline', () => {
    const target = path.join(makeDir(), 'plugin-data', 'demo', 'store.json');
    writeJsonAtomic(target, { hello: 'world' });
    expect(fs.readFileSync(target, 'utf8')).toBe('{\n  "hello": "world"\n}\n');
    expect(tmpLeftovers(path.dirname(target))).toEqual([]);
  });

  it('overwrites an existing file atomically', () => {
    const target = path.join(makeDir(), 'store.json');
    writeJsonAtomic(target, { v: 1 });
    writeJsonAtomic(target, { v: 2 });
    expect(JSON.parse(fs.readFileSync(target, 'utf8'))).toEqual({ v: 2 });
    expect(tmpLeftovers(path.dirname(target))).toEqual([]);
  });

  it('keeps the previous file intact and cleans the temp file when rename fails', () => {
    const target = path.join(makeDir(), 'store.json');
    writeJsonAtomic(target, { v: 'old' });
    const spy = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw new Error('EXDEV: cross-device link not permitted');
    });
    try {
      expect(() => writeJsonAtomic(target, { v: 'new' })).toThrow('EXDEV');
    } finally {
      spy.mockRestore();
    }
    expect(JSON.parse(fs.readFileSync(target, 'utf8'))).toEqual({ v: 'old' });
    expect(tmpLeftovers(path.dirname(target))).toEqual([]);
  });

  it('keeps the previous file intact when the write itself fails (disk full)', () => {
    const target = path.join(makeDir(), 'store.json');
    writeJsonAtomic(target, { v: 'old' });
    const spy = vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => {
      throw new Error('ENOSPC: no space left on device');
    });
    try {
      expect(() => writeJsonAtomic(target, { v: 'new' })).toThrow('ENOSPC');
    } finally {
      spy.mockRestore();
    }
    expect(JSON.parse(fs.readFileSync(target, 'utf8'))).toEqual({ v: 'old' });
    expect(tmpLeftovers(path.dirname(target))).toEqual([]);
  });
});
