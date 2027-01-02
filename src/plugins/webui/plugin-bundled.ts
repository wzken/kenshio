import fs from 'node:fs';
import path from 'node:path';
import { assertSafePluginFile, listPluginTargets, pluginIdOfSafeFile, type PluginTarget } from '../../runtime/plugin-targets.ts';
import { bundles } from '../../shared/bundles.ts';

/** A release owns its IDs for the lifetime of this manager, even if an entry disappears. */
export class BundledPlugins {
  readonly dir: string;
  private readonly pluginsDir: string;
  private readonly targets = new Map<string, PluginTarget>();
  private readonly reserved = new Map<string, PluginTarget>();

  constructor(pluginsDir: string) {
    this.pluginsDir = pluginsDir;
    this.dir = path.join(path.dirname(pluginsDir), 'bundled-plugins');
    this.discover();
  }

  private checkRoots() {
    const root = fs.lstatSync(this.dir, { throwIfNoEntry: false });
    if (!root && !this.targets.size) return;
    if (!root?.isDirectory()) throw new Error('官方插件目录 bundled-plugins 不可用');
    const writable = fs.lstatSync(this.pluginsDir, { throwIfNoEntry: false });
    if (writable && (!writable.isDirectory() || (root.dev === writable.dev && root.ino === writable.ino))) {
      throw new Error('用户插件目录必须是独立的真实目录');
    }
    return true;
  }

  private discover() {
    if (!this.checkRoots()) return;
    for (const target of listPluginTargets(this.dir, { bundled: true })) {
      const key = target.id.toLowerCase();
      assertSafePluginFile(target.relPath);
      if (this.targets.get(key)?.relPath === target.relPath) continue;
      if (this.reserved.has(key)) throw new Error(`官方插件 ID 重复：${target.id}`);
      this.targets.set(key, target);
      this.reserved.set(key, target);
      // Distribution suites contain the same code under a different top-level ID.
      for (const group of bundles) {
        if (!group.modules.includes(key)) continue;
        if (this.targets.has(`suite-${group.id}`)) throw new Error(`官方插件 ID 重复：${target.id}`);
        this.reserved.set(`suite-${group.id}`, target);
      }
    }
  }

  scan() {
    this.discover();
    const conflicts = new Map<string, string[]>();
    const users = listPluginTargets(this.pluginsDir).filter(target => {
      const owner = this.reserved.get(target.id.toLowerCase());
      if (!owner) return true;
      const files = conflicts.get(owner.id) ?? [];
      files.push(`plugins/${target.relPath}`);
      conflicts.set(owner.id, files);
      return false;
    });
    const warnings = new Map<string, string>();
    for (const [id, files] of conflicts) {
      warnings.set(id, `${files.join('、')} 与官方插件 ${id} 冲突，已忽略用户副本，原文件保留；请手动核对。`);
    }
    return { targets: [...this.targets.values(), ...users], warnings };
  }

  assertUserId(id: string) {
    this.discover();
    const owner = this.reserved.get(id.toLowerCase());
    if (owner) throw new Error(`与只读官方插件 ${owner.id} 冲突，不能通过用户插件操作覆盖或移除`);
  }

  /** Only the canonical release entry may use this ID, not alternate case or file form. */
  sourceDir(file: string) {
    const id = pluginIdOfSafeFile(file);
    const owner = this.reserved.get(id.toLowerCase());
    if (!owner) return this.pluginsDir;
    if (owner.relPath !== file) throw new Error(`与官方插件 ${owner.id} 冲突，请使用 ${owner.relPath}`);
    this.checkRoots();
    return this.dir;
  }
}
