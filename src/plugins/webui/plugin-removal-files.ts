import fs from 'node:fs';
import path from 'node:path';
import { SAFE_PLUGIN_ID_RE } from '../../runtime/plugin-targets.ts';

export type RemovalRoots = { pluginsDir: string; dataDir: string };
const areas = {
  code: [], private: ['plugin-data'], cache: ['cache'],
  history: ['plugin-history'], working: ['plugin-history', '.working'],
} as const;
export type RemovalPath = { area: keyof typeof areas; id: string };
type Target = RemovalPath & { identity: string | undefined };
type Stage = { source: string; parentId: string; dir: string; dirId: string; identity: string; moved: boolean };

const keyOf = (stat: fs.BigIntStats) => `${stat.dev}:${stat.ino}`;
const changed = () => new Error('插件目录已变化，请刷新后重新确认');

function directory(file: string) {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory() || stat.ino === 0n || fs.realpathSync.native(file) !== file) {
    throw new Error('拒绝清理链接或不安全的插件目录');
  }
  return stat;
}

function locate(roots: RemovalRoots, { area, id }: RemovalPath) {
  if (typeof area !== 'string' || !Object.hasOwn(areas, area) || typeof id !== 'string' || !SAFE_PLUGIN_ID_RE.test(id)
    || id.includes('..') || id in Object.prototype || id === 'prototype' || /(?:\.ts|\.)$/i.test(id)
    || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(id)) throw new Error('插件清理目标无效');
  const base = path.resolve(area === 'code' ? roots.pluginsDir : roots.dataDir);
  const other = path.resolve(area === 'code' ? roots.dataDir : roots.pluginsDir);
  if (!roots.pluginsDir || !roots.dataDir || base === path.parse(base).root || other === base
    || base.startsWith(other + path.sep) || other.startsWith(base + path.sep)) throw new Error('插件清理根目录无效');
  let parent = base;
  let parentStat = directory(parent);
  for (const segment of areas[area]) {
    if (!parentStat) return;
    parent = path.join(parent, segment);
    const next = directory(parent);
    if (next && next.dev !== parentStat.dev) throw new Error('拒绝跨挂载目录清理');
    parentStat = next;
  }
  if (!parentStat) return;
  const source = path.join(parent, id);
  const stat = directory(source);
  if (!stat) return;
  if (stat.dev !== parentStat.dev) throw new Error('拒绝清理挂载目录');
  return { source, parentId: keyOf(parentStat), identity: keyOf(stat) };
}

/** Do not bind mtime/ctime: stopping a plugin can flush files to this same directory. */
export function inspectRemovalPath(roots: RemovalRoots, target: RemovalPath): string | undefined {
  return locate(roots, target)?.identity;
}

function verify(dir: string, expected: string) {
  const stat = directory(dir);
  if (!stat || keyOf(stat) !== expected) throw changed();
  return stat;
}

function verifyStage(item: Stage) {
  verify(path.dirname(item.source), item.parentId);
  verify(item.dir, item.dirId);
}

// OverlayFS can report a backing device for regular files and the overlay device
// for directories. Never extend this exception to directory traversal or links.
const OVERLAYFS_SUPER_MAGIC = 0x794c7630n;
function removableEntry(dir: string, file: string, device: bigint, stat: fs.BigIntStats) {
  if (stat.isDirectory()) return stat.dev === device;
  if (!stat.isFile() || stat.nlink !== 1n) return false;
  if (stat.dev === device) return true;
  return fs.statfsSync(dir, { bigint: true }).type === OVERLAYFS_SUPER_MAGIC
    && fs.statfsSync(file, { bigint: true }).type === OVERLAYFS_SUPER_MAGIC;
}

// Bounded preflight and cleanup use lstat, never recursive rm. For cleanup each
// subdirectory must also be movable: even a same-device bind mount cannot be
// renamed into the private staging directory. Do not descend if that fails.
function visit(dir: string, identity: string, budget: { left: number }, stage?: Stage, depth = 0) {
  if (depth > 32) throw new Error('插件目录层级过深');
  const root = verify(dir, identity);
  const stream = fs.opendirSync(dir);
  const names: string[] = [];
  try {
    for (let entry = stream.readSync(); entry; entry = stream.readSync()) {
      if (--budget.left < 0) throw new Error('插件目录条目过多');
      if (entry.name.includes('\ufffd') || path.dirname(path.join(dir, entry.name)) !== dir) throw changed();
      names.push(entry.name);
    }
  } finally { stream.closeSync(); }
  for (const name of names) {
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file, { bigint: true });
    if (!removableEntry(dir, file, root.dev, stat)) {
      throw new Error('插件目录中存在链接、挂载点或特殊文件，请先手动核对');
    }
    if (!stage) {
      if (stat.isDirectory()) visit(file, keyOf(stat), budget, undefined, depth + 1);
      continue;
    }
    verify(dir, identity);
    if (stat.isDirectory()) {
      verifyStage(stage);
      const next = path.join(stage.dir, `tree-${budget.left}`);
      if (fs.lstatSync(next, { throwIfNoEntry: false })) throw changed();
      fs.renameSync(file, next);
      visit(next, keyOf(stat), budget, stage, depth + 1);
    } else fs.unlinkSync(file);
  }
  if (stage) {
    verify(dir, identity);
    fs.rmdirSync(dir);
  }
}

/** The manager holds the plugin lock and owns all runtime/configuration changes. */
export function stageRemoval(roots: RemovalRoots, targets: Target[]) {
  const staged: Stage[] = [];
  let settled = false;
  let warning: string | undefined;
  function rollback() {
    if (settled) return;
    settled = true;
    const retained: string[] = [];
    for (const item of staged.reverse()) {
      try {
        verifyStage(item);
        if (item.moved) {
          const saved = path.join(item.dir, 'original');
          verify(saved, item.identity);
          if (fs.lstatSync(item.source, { throwIfNoEntry: false })) throw changed();
          fs.renameSync(saved, item.source);
        }
        fs.rmdirSync(item.dir);
      } catch { retained.push(item.dir); }
    }
    if (retained.length) throw new Error(`无法完整还原，请手动核对暂存目录：${retained.join('、')}`);
  }
  function commit() {
    if (settled) return warning;
    settled = true;
    const retained: string[] = [];
    const budget = { left: 30_000 };
    for (const item of staged) {
      try {
        verifyStage(item);
        visit(path.join(item.dir, 'original'), item.identity, budget, item);
        verifyStage(item);
        fs.rmdirSync(item.dir);
      } catch { retained.push(item.dir); }
    }
    if (retained.length) warning = `清理未完成，请手动核对暂存目录：${retained.join('、')}`;
    return warning;
  }
  try {
    const budget = { left: 30_000 };
    for (const target of targets) {
      const found = locate(roots, target);
      if (found?.identity !== target.identity) throw changed();
      if (!found) continue;
      const parent = path.dirname(found.source);
      verify(parent, found.parentId);
      const dir = fs.mkdtempSync(path.join(parent, `.remove-${target.id}-`));
      const stat = directory(dir);
      if (!stat || keyOf(stat) === found.identity) throw changed();
      const item = { ...found, dir, dirId: keyOf(stat), moved: false };
      staged.push(item);
      verifyStage(item);
      verify(item.source, item.identity);
      const saved = path.join(dir, 'original');
      if (fs.lstatSync(saved, { throwIfNoEntry: false })) throw changed();
      fs.renameSync(item.source, saved);
      item.moved = true;
      visit(saved, item.identity, budget);
    }
  } catch (error) {
    rollback();
    throw error;
  }
  return { commit, rollback };
}
