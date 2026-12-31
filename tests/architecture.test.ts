import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';

/**
 * 架构一致性测试（ARCHITECTURE.md §2.1 / AGENTS.md §1.2 的机器化版本）。
 *
 * 这些约定此前只写在文档里，靠人工自觉维护，已经出现过偏离（例如 webui/index.ts
 * 超过软上限、PLUGINS.md 索引与代码不同步）。这里把可判定的部分固化为测试，
 * 让"结构漂移"在 CI 阶段就暴露。
 */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC_PLUGINS = path.join(REPO_ROOT, 'src', 'plugins');
const BUSINESS_PLUGINS = path.join(REPO_ROOT, 'plugins');

/**
 * 服务型插件白名单：仅用于"声明 kind=service 必须显式登记"这一控制面约定。
 * 业务插件已无行数硬上限（历史归档里的 ≤180 行表述已作废）。
 */
const SERVICE_PLUGIN_IDS = new Set<string>();

function isServicePlugin(dir: string): boolean {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8')) as { kind?: unknown };
    return manifest?.kind === 'service';
  } catch {
    return false;
  }
}

function listFiles(dir: string, ext: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      // 加载器的工作副本（plugins/.copy-<id>-<nonce>/）不是可维护源码，必须排除；
      // 否则热重载一次目录插件就会让体量门禁误报。
      if (entry.name.startsWith('.')) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(ext)) out.push(full);
    }
  };
  walk(dir);
  return out;
}

const rel = (file: string) => path.relative(REPO_ROOT, file).split(path.sep).join('/');

describe('architecture conformance (ARCHITECTURE.md §2.1 / AGENTS.md §1.2)', () => {
  it('keeps every core plugin barrel free of logic (re-export only)', () => {
    const violations: string[] = [];
    for (const file of fs.readdirSync(SRC_PLUGINS).filter((f) => f.endsWith('.ts'))) {
      const name = file.slice(0, -3);
      if (!fs.existsSync(path.join(SRC_PLUGINS, name))) continue; // 单文件核心插件不受 barrel 约束
      const source = fs.readFileSync(path.join(SRC_PLUGINS, file), 'utf8');
      const sf = ts.createSourceFile(file, source, ts.ScriptTarget.ESNext, true);
      for (const stmt of sf.statements) {
        const isBarrelStatement =
          ts.isImportDeclaration(stmt) ||
          ts.isExportDeclaration(stmt) ||
          ts.isExportAssignment(stmt) ||
          (ts.isVariableStatement(stmt) &&
            stmt.declarationList.declarations.every((d) => {
              const init = d.initializer;
              return init !== undefined && ts.isIdentifier(init);
            }));
        if (!isBarrelStatement) {
          violations.push(`src/plugins/${file}:${sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1}`);
        }
      }
    }
    expect(violations, `核心插件 barrel 只允许 re-export，发现逻辑代码：${violations.join(', ')}`).toEqual([]);
  });

  it('keeps the service-plugin tier explicit and allowlisted', () => {
    const violations: string[] = [];
    for (const id of SERVICE_PLUGIN_IDS) {
      const dir = path.join(BUSINESS_PLUGINS, id);
      if (!fs.existsSync(dir) || !isServicePlugin(dir)) {
        violations.push(`plugins/${id} 缺少 plugin.json 或未声明 kind=service`);
      }
    }
    for (const entry of fs.readdirSync(BUSINESS_PLUGINS, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const dir = path.join(BUSINESS_PLUGINS, entry.name);
      if (isServicePlugin(dir) && !SERVICE_PLUGIN_IDS.has(entry.name)) {
        violations.push(`plugins/${entry.name} 声明了 service，但不在 SERVICE_PLUGIN_IDS 白名单`);
      }
    }
    expect(violations, violations.join('; ')).toEqual([]);
  });



  it('names business plugins after the ext-/tool- convention and exports the four-part contract', () => {
    const violations: string[] = [];
    const targets = fs
      .readdirSync(BUSINESS_PLUGINS, { withFileTypes: true })
      .filter((e) => !e.name.startsWith('.'))
      .map((e) => {
        if (e.isFile() && e.name.endsWith('.ts')) return { id: e.name.slice(0, -3), entry: path.join(BUSINESS_PLUGINS, e.name) };
        const index = path.join(BUSINESS_PLUGINS, e.name, 'index.ts');
        if (e.isDirectory() && fs.existsSync(index)) return { id: e.name, entry: index };
        return null;
      })
      .filter((t): t is { id: string; entry: string } => t !== null);
    for (const { id, entry } of targets) {
      if (!/^(ext|tool)-[a-z0-9-]+$/.test(id) && !SERVICE_PLUGIN_IDS.has(id)) {
        violations.push(`命名不合约定: plugins/${id}`);
        continue;
      }
      const file = `${id}/index.ts`;
      const sf = ts.createSourceFile(
        file,
        fs.readFileSync(entry, 'utf8'),
        ts.ScriptTarget.ESNext,
        true,
      );
      const exported = new Set<string>();
      for (const stmt of sf.statements) {
        const mods = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
        const isExported = mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
        if (!isExported) continue;
        if (ts.isFunctionDeclaration(stmt) && stmt.name) exported.add(stmt.name.text);
        if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            if (ts.isIdentifier(decl.name)) exported.add(decl.name.text);
            if (ts.isObjectBindingPattern(decl.name)) {
              for (const binding of decl.name.elements) {
                if (ts.isIdentifier(binding.name)) exported.add(binding.name.text);
              }
              const call = decl.initializer;
              if (call && ts.isCallExpression(call) && call.expression.getText(sf) === 'definePlugin') {
                const [declaredId] = call.arguments;
                if (!declaredId || !ts.isStringLiteral(declaredId) || declaredId.text !== id) {
                  violations.push(`plugins/${file} 声明的模块 ID 必须与安装路径一致`);
                }
              }
            }
          }
        }
      }
      for (const required of ['name', 'inject', 'apply']) {
        if (!exported.has(required)) violations.push(`plugins/${file} 缺少导出 ${required}`);
      }
    }
    expect(violations, violations.join('; ')).toEqual([]);
  });

  it('keeps PLUGINS.md §0.1 implementation index in sync with plugins/ (both shapes)', () => {
    const documentedIds =
      fs
        .readFileSync(path.join(REPO_ROOT, 'PLUGINS.md'), 'utf8')
        .match(/`plugins\/[a-z0-9-]+(?:\.ts|\/index\.ts|\/)`/g)
        ?.map((m) =>
          m
            .replace(/`/g, '')
            .replace(/^plugins\//, '')
            .replace(/\/index\.ts$/, '')
            .replace(/\/$/, '')
            .replace(/\.ts$/, ''),
        ) ?? [];
    const documentedSet = new Set(documentedIds.map((id) => `plugins/${id}`));
    const actual = fs
      .readdirSync(BUSINESS_PLUGINS, { withFileTypes: true })
      .filter((e) => !e.name.startsWith('.'))
      .map((e) => {
        if (e.isFile() && e.name.endsWith('.ts')) return `plugins/${e.name.slice(0, -3)}`;
        return fs.existsSync(path.join(BUSINESS_PLUGINS, e.name, 'index.ts'))
          ? `plugins/${e.name}`
          : null;
      })
      .filter((v): v is string => v !== null);
    const missing = actual.filter((f) => !documentedSet.has(f));
    const phantom = [...documentedSet].filter((f) => !actual.includes(f));
    expect(missing, `PLUGINS.md 索引缺少：${missing.join(', ')}`).toEqual([]);
    expect(phantom, `PLUGINS.md 索引存在已不存在的插件：${phantom.join(', ')}`).toEqual([]);
  });
});
