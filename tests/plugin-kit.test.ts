import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createActionCardBlock,
  createDeliverable,
  createPluginJsonStore,
  writeJsonAtomic,
} from '../src/plugin-kit.ts';
import { Context, type Deliverable } from '../src/contracts.ts';
import { parseActionCard, sanitizeActionCards } from '../src/engine/action-card.ts';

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

  it('stages the new contents in a private, exclusively created file', () => {
    const target = path.join(makeDir(), 'store.json');
    const write = vi.spyOn(fs, 'writeFileSync');
    try {
      writeJsonAtomic(target, { v: 1 });
      expect(write).toHaveBeenCalledWith(expect.any(String), '{\n  "v": 1\n}\n', {
        encoding: 'utf8', mode: 0o600, flag: 'wx',
      });
      if (process.platform !== 'win32') expect(fs.statSync(target).mode & 0o777).toBe(0o600);
    } finally {
      write.mockRestore();
    }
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

describe('plugin-kit createPluginJsonStore', () => {
  const dirs: string[] = [];
  const makeDir = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-plugin-store-'));
    dirs.push(dir);
    return dir;
  };

  afterEach(() => {
    while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it('uses the storage service when available and falls back to dataDir/plugin-data', () => {
    const storageDir = path.join(makeDir(), 'storage-owner');
    const storageCtx = {
      get(name: string) {
        return name === 'storage' ? { pluginDataDir: () => storageDir } : undefined;
      },
    } as unknown as Context;
    const viaStorage = createPluginJsonStore(storageCtx, 'demo', 'store.json', {
      defaultValue: () => ({ value: 0 }),
    });
    expect(viaStorage.filePath).toBe(path.join(storageDir, 'store.json'));

    const dataDir = makeDir();
    const fallback = createPluginJsonStore(new Context(), 'demo', 'store.json', {
      dataDir,
      defaultValue: () => ({ value: 0 }),
    });
    expect(fallback.filePath).toBe(path.join(dataDir, 'plugin-data', 'demo', 'store.json'));
  });

  it('returns a fresh default on missing or corrupt JSON and supports migrate + validate', () => {
    const store = createPluginJsonStore(new Context(), 'demo', 'state.json', {
      dataDir: makeDir(),
      defaultValue: () => ({ version: 1, names: [] as string[] }),
      migrate: (raw) => {
        const value = raw as { names?: unknown; version?: unknown };
        return {
          version: value.version === 1 ? 2 : typeof value.version === 'number' ? value.version : 2,
          names: Array.isArray(value.names) ? value.names.filter((item): item is string => typeof item === 'string') : [],
        };
      },
      validate: (value): value is { version: number; names: string[] } => {
        if (!value || typeof value !== 'object') return false;
        const item = value as { version?: unknown; names?: unknown };
        return item.version === 2 && Array.isArray(item.names);
      },
    });
    const first = store.load();
    const second = store.load();
    expect(first).toEqual({ version: 1, names: [] });
    expect(first).not.toBe(second);
    first.names.push('mutated');
    expect(second.names).toEqual([]);

    fs.writeFileSync(store.filePath, '{"names":["a",1],"version":1}', 'utf8');
    expect(store.load()).toEqual({ version: 2, names: ['a'] });

    fs.writeFileSync(store.filePath, '{broken', 'utf8');
    expect(store.load()).toEqual({ version: 1, names: [] });

    fs.writeFileSync(store.filePath, '{"version":9,"names":[]}', 'utf8');
    expect(store.load()).toEqual({ version: 1, names: [] });
  });

  it('saves atomically and update reads, mutates and persists', () => {
    const store = createPluginJsonStore(new Context(), 'demo', 'counter.json', {
      dataDir: makeDir(),
      defaultValue: () => ({ count: 0 }),
    });
    store.save({ count: 3 });
    expect(JSON.parse(fs.readFileSync(store.filePath, 'utf8'))).toEqual({ count: 3 });
    expect(store.update((current) => ({ count: current.count + 2 }))).toEqual({ count: 5 });
    expect(JSON.parse(fs.readFileSync(store.filePath, 'utf8'))).toEqual({ count: 5 });
  });

  it('rejects traversal, separators, control chars and Windows reserved filenames', () => {
    const ctx = new Context();
    const dataDir = makeDir();
    for (const fileName of [
      '../x.json',
      'a/b.json',
      'a\\b.json',
      '',
      'CON.json',
      'bad\u0000.json',
      'a:b.json',
      'a?.json',
      '.',
    ]) {
      expect(() =>
        createPluginJsonStore(ctx, 'demo', fileName, { dataDir, defaultValue: () => ({}) }),
      ).toThrow();
    }
    expect(() =>
      createPluginJsonStore(ctx, '../demo', 'store.json', { dataDir, defaultValue: () => ({}) }),
    ).toThrow();
  });
});

describe('plugin-kit interaction helpers', () => {
  it('serializes a sanitized action-card block that the server gate accepts', () => {
    const block = createActionCardBlock({
      title: '下一步\u0000',
      description: '继续配置',
      actions: [
        { label: '继续', kind: 'prompt', prompt: '继续' },
        { label: '日志', kind: 'navigate', route: 'observability/logs' },
      ],
    });
    expect(block.startsWith('```action-card\n')).toBe(true);
    expect(block).not.toContain('\u0000');
    expect(sanitizeActionCards(block)).toBe(block);
    const body = block.split('\n')[1] ?? '';
    expect(parseActionCard(JSON.parse(body) as unknown)).toMatchObject({
      title: '下一步',
      actions: [
        { label: '继续', kind: 'prompt', prompt: '继续' },
        { label: '日志', kind: 'navigate', route: 'observability/logs' },
      ],
    });
  });

  it('rejects invalid action count/routes and unsafe deliverables', () => {
    expect(() =>
      createActionCardBlock({
        title: 'too many',
        actions: Array.from({ length: 9 }, (_, index) => ({
          label: `button-${index}`,
          kind: 'prompt' as const,
          prompt: 'go',
        })),
      }),
    ).toThrow();
    expect(() =>
      createActionCardBlock({
        title: 'bad route',
        actions: [{ label: '外链', kind: 'navigate', route: 'https://evil.test' }],
      }),
    ).toThrow();

    expect(createDeliverable({ path: 'reports/a.md', kind: 'markdown', title: '报告\u0000' })).toEqual({
      path: 'reports/a.md',
      kind: 'markdown',
      title: '报告',
    });
    expect(() => createDeliverable({ path: '../secret.txt', kind: 'file' })).toThrow();
    expect(() => createDeliverable({ path: '/etc/passwd', kind: 'file' })).toThrow();
    expect(() => createDeliverable({ path: 'file:///etc/passwd', kind: 'file' })).toThrow();
    expect(() => createDeliverable({ path: 'bad\u0000.txt', kind: 'file' })).toThrow();
    expect(() =>
      createDeliverable({ path: 'ok.txt', kind: 'shell' as Deliverable['kind'] }),
    ).toThrow();
  });
});
