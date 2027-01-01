import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { inspectRemovalPath, stageRemoval, type RemovalPath } from '../src/plugins/webui/plugin-removal-files.ts';

function fixture() {
  const tmp = fs.realpathSync(os.tmpdir());
  const base = fs.mkdtempSync(path.join(tmp, 'kenshio-erase-'));
  onTestFinished(() => {
    if (path.dirname(base) !== tmp || fs.realpathSync(base) !== base) throw new Error('Unexpected fixture path');
    fs.rmSync(base, { recursive: true });
  });
  const roots = { pluginsDir: path.join(base, 'plugins'), dataDir: path.join(base, 'data') };
  const dirs = {
    code: roots.pluginsDir,
    private: path.join(roots.dataDir, 'plugin-data'),
    cache: path.join(roots.dataDir, 'cache'),
    history: path.join(roots.dataDir, 'plugin-history'),
    working: path.join(roots.dataDir, 'plugin-history', '.working'),
  };
  const id = 'sample-1.0';
  type Area = keyof typeof dirs;
  const folder = (area: Area, name = id) => path.join(dirs[area], name);
  const create = (area: Area, name = id) => {
    const file = path.join(folder(area, name), 'nested', 'value');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, area);
    return file;
  };
  const target = (area: Area) => ({ area, id, identity: inspectRemovalPath(roots, { area, id }) });
  const staged = (area: Area) => {
    const dir = fs.readdirSync(dirs[area]).find(file => file.startsWith('.remove-'));
    if (!dir) throw new Error('Staging directory missing');
    return path.join(dirs[area], dir);
  };
  return { id, roots, dirs, folder, create, target, staged };
}

describe('plugin directory removal', () => {
  it('accepts split file device numbers only on OverlayFS, never for a directory or a foreign filesystem', () => {
    const { roots, create, target } = fixture();
    const file = create('code');
    const reviewed = target('code');
    const lstat = fs.lstatSync;
    const statfs = fs.statfsSync;
    let split = 'nested';
    let mounted = false;
    const fakeStat = vi.spyOn(fs, 'lstatSync').mockImplementation((name, options) => {
      const stat = lstat(name, options);
      if (stat && typeof stat.dev === 'bigint' && path.basename(String(name)) === split) stat.dev += 1n;
      return stat;
    });
    const fakeFs = vi.spyOn(fs, 'statfsSync').mockImplementation((name, options) => {
      const stat = statfs(name, options);
      stat.type = mounted && path.basename(String(name)) === 'value' ? 0x01021994n : 0x794c7630n;
      return stat;
    });
    try {
      expect(() => stageRemoval(roots, [reviewed])).toThrow(/挂载点/);
      split = 'value';
      mounted = true;
      expect(() => stageRemoval(roots, [reviewed])).toThrow(/挂载点/);
      expect(fs.readFileSync(file, 'utf8')).toBe('code');
      mounted = false;
      stageRemoval(roots, [reviewed]).rollback();
      expect(fs.readFileSync(file, 'utf8')).toBe('code');
      expect(stageRemoval(roots, [reviewed]).commit()).toBeUndefined();
      expect(fs.existsSync(file)).toBe(false);
    } finally { fakeFs.mockRestore(); fakeStat.mockRestore(); }
  });

  it('stages on each filesystem, retains sibling directories and supports rollback before final cleanup', () => {
    const { roots, create, folder, target, dirs, staged } = fixture();
    const areas = ['code', 'private', 'history', 'working', 'cache'] as const;
    const files = areas.map(area => create(area));
    const other = areas.map(area => create(area, 'sample-1.0-other'));
    const targets = areas.map(target);
    fs.writeFileSync(path.join(folder('private'), 'flushed'), 'stop');
    const pending = stageRemoval(roots, targets);
    for (const area of areas) {
      expect(fs.existsSync(folder(area))).toBe(false);
      expect(path.dirname(staged(area))).toBe(dirs[area]);
    }
    pending.rollback();
    expect(files.map(file => fs.readFileSync(file, 'utf8'))).toEqual(areas);
    const next = stageRemoval(roots, targets);
    expect(next.commit()).toBeUndefined();
    next.rollback();
    for (const area of areas) {
      expect(target(area).identity).toBeUndefined();
      expect(fs.readdirSync(dirs[area]).some(file => file.startsWith('.remove-'))).toBe(false);
    }
    expect(other.map(file => fs.readFileSync(file, 'utf8'))).toEqual(areas);
  });

  it('refuses reserved names, non-directories and unsafe parent directories', () => {
    const { roots, dirs, folder, id, create, target } = fixture();
    for (const name of ['', '..', 'a..b', '/tmp', '.working', 'a/b', 'a\\b', 'cmd.ts', 'con', 'constructor', 'a.']) {
      expect(() => inspectRemovalPath(roots, { area: 'code', id: name })).toThrow();
    }
    const invalid = { area: 'invalid', id };
    expect(() => inspectRemovalPath(roots, invalid as RemovalPath)).toThrow();
    expect(() => inspectRemovalPath({ ...roots, pluginsDir: path.parse(roots.pluginsDir).root }, { area: 'code', id })).toThrow();
    expect(() => inspectRemovalPath({ ...roots, dataDir: folder('code') }, { area: 'code', id })).toThrow();
    expect(target('private').identity).toBeUndefined();
    create('code');
    fs.mkdirSync(roots.dataDir);
    fs.symlinkSync(roots.pluginsDir, dirs.private, 'dir');
    expect(() => target('private')).toThrow(/链接/);
    fs.mkdirSync(dirs.history);
    fs.writeFileSync(folder('history'), 'file');
    expect(() => target('history')).toThrow();
    fs.symlinkSync(folder('code'), dirs.working, 'dir');
    expect(() => target('working')).toThrow(/链接/);
  });

  it('rolls earlier moves back if an absent or reviewed target was replaced', () => {
    const { roots, folder, create, target } = fixture();
    const file = create('code');
    const absent = target('private');
    create('private');
    const old = target('private');
    const privateDir = folder('private');
    expect(fs.realpathSync(privateDir)).toBe(path.join(roots.dataDir, 'plugin-data', old.id));
    fs.renameSync(privateDir, privateDir + '-previous');
    create('private');
    for (const invalid of [absent, old]) {
      expect(() => stageRemoval(roots, [target('code'), invalid])).toThrow(/已变化/);
      expect(fs.readFileSync(file, 'utf8')).toBe('code');
    }
  });

  it('refuses links and excessive depth before any deletion', () => {
    const { roots, folder, create, target } = fixture();
    const sibling = create('cache', 'other');
    create('code');
    create('private');
    fs.symlinkSync(path.dirname(sibling), path.join(folder('private'), 'link'), 'dir');
    fs.linkSync(sibling, path.join(folder('code'), 'linked-file'));
    for (const area of ['private', 'code'] as const) {
      expect(() => stageRemoval(roots, [target(area)])).toThrow(/链接/);
      expect(fs.existsSync(folder(area))).toBe(true);
    }
    fs.mkdirSync(path.join(folder('history'), 'nested/'.repeat(33)), { recursive: true });
    expect(() => stageRemoval(roots, [target('history')])).toThrow(/层级/);
    expect(fs.readFileSync(sibling, 'utf8')).toBe('cache');
  });

  it('retains the staged original when a new object appears at rollback', () => {
    const { roots, create, target, staged } = fixture();
    const file = create('code');
    create('private');
    const changes = stageRemoval(roots, [target('code'), target('private')]);
    const replacement = create('private');
    fs.writeFileSync(replacement, 'new');
    expect(() => changes.rollback()).toThrow(/暂存目录/);
    expect(fs.readFileSync(replacement, 'utf8')).toBe('new');
    expect(fs.readFileSync(path.join(staged('private'), 'original', 'nested', 'value'), 'utf8')).toBe('private');
    expect(fs.readFileSync(file, 'utf8')).toBe('code');
  });

  it('reports an actionable warning without following a replaced stage on commit', () => {
    const { roots, create, target, staged } = fixture();
    create('code');
    const other = create('private', 'other');
    const changes = stageRemoval(roots, [target('code')]);
    const dir = staged('code');
    const original = path.join(dir, 'original');
    expect(fs.realpathSync(original)).toBe(original);
    fs.renameSync(original, path.join(dir, 'previous'));
    fs.symlinkSync(path.dirname(other), original, 'dir');
    expect(changes.commit()).toContain(dir);
    expect(changes.commit()).toContain(dir);
    expect(fs.readFileSync(other, 'utf8')).toBe('private');
  });
});
