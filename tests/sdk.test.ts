import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { Context, CONTRACT_VERSION, pluginLogger, writeJsonAtomic } from '#kenshio/sdk';
import type { DeliveryTarget, ScopeKey, ToolExecution } from '#kenshio/sdk';
import { GRAPH_TOPOLOGY_VERSION } from '../src/engine/contracts.ts';
import { ADMIN_DIRECTORY_PATH, MEMBER_ALIAS_TTL_MS } from '../src/ledger/contracts.ts';
import { MEDIA_BUNDLE_MANIFEST, MEDIA_FTS_TABLE, MEDIA_VEC_TABLE } from '../src/runtime/media-contracts.ts';
import type { DeliveryTarget as PlatformDeliveryTarget } from '../src/runtime/platform-contracts.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function pluginFiles(folder: string): string[] {
  return fs.readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name.startsWith('.')) return [];
    const file = path.join(folder, entry.name);
    if (entry.isDirectory()) return pluginFiles(file);
    return entry.isFile() && entry.name.endsWith('.ts') ? [file] : [];
  });
}

describe('public plugin SDK', () => {
  it('loads through the native ESM subpath and preserves shared type identity', () => {
    expect(CONTRACT_VERSION).toBe(2);
    expect(typeof Context).toBe('function');
    expect(typeof pluginLogger).toBe('function');
    expect(typeof writeJsonAtomic).toBe('function');
    expectTypeOf<DeliveryTarget>().toEqualTypeOf<PlatformDeliveryTarget>();
    expectTypeOf<ScopeKey>().toExtend<string>();
    expectTypeOf<ToolExecution['toolName']>().toBeString();
  });

  it('keeps domain constants with their owning layer', () => {
    expect(GRAPH_TOPOLOGY_VERSION).toBe(2);
    expect(ADMIN_DIRECTORY_PATH).toBe('data/admins.json');
    expect(MEMBER_ALIAS_TTL_MS).toBe(30 * 24 * 60 * 60 * 1000);
    expect(MEDIA_BUNDLE_MANIFEST).toBe('manifest.json');
    expect(MEDIA_FTS_TABLE).toBe('fts_media');
    expect(MEDIA_VEC_TABLE).toBe('vec_media');
  });

  it('exposes an explicit surface without kernel construction or replay internals', () => {
    const source = fs.readFileSync(path.join(ROOT, 'src/sdk.ts'), 'utf8');
    const parsed = ts.createSourceFile('sdk.ts', source, ts.ScriptTarget.Latest, true);
    const names: string[] = [];
    for (const statement of parsed.statements) {
      if (!ts.isExportDeclaration(statement)) continue;
      expect(statement.exportClause, 'SDK must enumerate every public export').toBeDefined();
      if (statement.exportClause && ts.isNamedExports(statement.exportClause)) {
        names.push(...statement.exportClause.elements.map((item) => item.name.text));
      }
    }
    expect(names).toContain('PluginConfigSchema');
    expect(names).toContain('ToolSpec');
    expect(names).toContain('CognitiveLedger');
    expect(names).not.toContain('ActorSchedulerOptions');
    expect(names).not.toContain('ReplayOptions');
    expect(names).not.toContain('MediaVaultOptions');
  });

  it('ISOL-01: routes every plugin core import, export and type query through the SDK', () => {
    const violations: string[] = [];
    for (const file of pluginFiles(path.join(ROOT, 'plugins'))) {
      const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node): void => {
        if (ts.isStringLiteral(node) && (
          ts.isImportDeclaration(node.parent)
          || ts.isExportDeclaration(node.parent)
          || ts.isLiteralTypeNode(node.parent) && ts.isImportTypeNode(node.parent.parent)
          || ts.isCallExpression(node.parent) && node.parent.expression.kind === ts.SyntaxKind.ImportKeyword
        )) {
          const specifier = node.text;
          const resolved = specifier.startsWith('.') ? path.resolve(path.dirname(file), specifier) : specifier;
          if (specifier === '@deepseek-ai/cordis' || resolved.startsWith(path.join(ROOT, 'src') + path.sep)) {
            violations.push(`${path.relative(ROOT, file)} imports ${specifier}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    expect(violations).toEqual([]);
  });
});
