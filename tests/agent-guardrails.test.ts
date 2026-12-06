import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

function walkFiles(dir: string, exts: readonly string[]): string[] {
  const full = path.join(REPO_ROOT, dir);
  if (!fs.existsSync(full)) return [];
  const out: string[] = [];
  const stack = [full];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const next = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(next);
      else if (exts.some((ext) => entry.name.endsWith(ext))) out.push(next);
    }
  }
  return out;
}

const rel = (file: string): string => path.relative(REPO_ROOT, file).split(path.sep).join('/');

const legacyBrandColorLimit: Record<string, number> = {
  'web/src/components/ui/select.tsx': 0,
  'web/src/views/cognitive/FlowLens.tsx': 5,
  'web/src/views/cognitive/ProactiveConfigCard.tsx': 6,
  'web/src/views/cognitive/space-lens.css': 2,
  'web/src/views/cognitive/SpaceLens.tsx': 29,
  'web/src/views/cognitive/WorkingMemoryLens.tsx': 7,
  'web/src/views/CommandToolsPanel.tsx': 2,
  'web/src/views/ConfigCenterView.tsx': 18,
  'web/src/views/ConfigsAndLogsView.tsx': 1,
  'web/src/views/McpSkillsPanel.tsx': 4,
  'web/src/views/MediaVaultView.tsx': 11,
  'web/src/views/models/EmbeddingEnginePanel.tsx': 6,
  'web/src/views/models/ModelCatalogPanel.tsx': 1,
  'web/src/views/models/ProviderModelsPanel.tsx': 6,
  'web/src/views/models/TaskRoutingPanel.tsx': 4,
  'web/src/views/ObservabilityView.tsx': 2,
  'web/src/views/SecurityMaintenancePanel.tsx': 2,
};

describe('Executable Agent Guardrails (replaces prose rules from AGENTS.md)', () => {
  it('GUARD-01: forbids TODO / NotImplemented placeholders in src/ and plugins/', () => {
    const hits: string[] = [];
    for (const file of [...walkFiles('src', ['.ts', '.mjs']), ...walkFiles('plugins', ['.ts', '.mjs'])]) {
      const text = fs.readFileSync(file, 'utf8');
      if (/\b(?:TODO|NotImplemented)\b/.test(text)) hits.push(rel(file));
    }
    expect(hits).toEqual([]);
  });

  it('GUARD-02: forbids it.skip / it.todo / test.skip / describe.skip in tests/', () => {
    const hits: string[] = [];
    for (const file of walkFiles('tests', ['.ts'])) {
      const text = fs.readFileSync(file, 'utf8');
      if (/\b(?:it|test|describe)\.(?:skip|todo)\s*\(/.test(text)) hits.push(rel(file));
    }
    expect(hits).toEqual([]);
  });

  it('GUARD-03: forbids raw SQL against core ledger/media tables inside plugins/', () => {
    const hits: string[] = [];
    const coreSqlRe = /\b(?:FROM|INTO|UPDATE|DELETE\s+FROM)\s+(?:atoms|links|core_blocks|personas|media_assets)\b/i;
    for (const file of walkFiles('plugins', ['.ts', '.mjs'])) {
      const text = fs.readFileSync(file, 'utf8');
      if (coreSqlRe.test(text)) hits.push(rel(file));
    }
    expect(hits).toEqual([]);
  });

  it('GUARD-04: forbids re-introducing retired self-evolution paths or legacy plugins/ui HTML pages', () => {
    expect(fs.existsSync(path.join(REPO_ROOT, 'src/evolution'))).toBe(false);
    expect(fs.existsSync(path.join(REPO_ROOT, 'src/plugins/evolver-pi'))).toBe(false);
    expect(fs.existsSync(path.join(REPO_ROOT, 'plugins/ui'))).toBe(false);
  });

  it('GUARD-05: forbids bare confirm() / prompt() calls in web/src/', () => {
    const hits: string[] = [];
    for (const file of walkFiles('web/src', ['.ts', '.tsx'])) {
      const text = fs.readFileSync(file, 'utf8');
      if (/(?<![.\w])(?:confirm|prompt)\s*\(/.test(text)) hits.push(rel(file));
    }
    expect(hits).toEqual([]);
  });

  it('GUARD-06: preserves single vendor chunk strategy in web/vite.config.ts', () => {
    const viteCfg = fs.readFileSync(path.join(REPO_ROOT, 'web/vite.config.ts'), 'utf8');
    expect(viteCfg).toMatch(/manualChunks/);
    expect(viteCfg).toMatch(/['"]vendor['"]/);
  });

  it('GUARD-07: forbids .js relative imports in src/ and plugins/ when a sibling .ts file exists (Node 22 native stripping)', () => {
    const hits: string[] = [];
    const importRe = /(?:import|export)\s+(?:type\s+)?(?:[^'"]*?from\s+)?['"](\.\.?\/[^'"]+\.js)['"]/g;
    for (const file of [...walkFiles('src', ['.ts']), ...walkFiles('plugins', ['.ts'])]) {
      const text = fs.readFileSync(file, 'utf8');
      for (const match of text.matchAll(importRe)) {
        const spec = match[1]!;
        const tsCandidate = path.resolve(path.dirname(file), spec.replace(/\.js$/, '.ts'));
        if (fs.existsSync(tsCandidate)) hits.push(`${rel(file)} -> ${spec}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it('GUARD-08: prevents increasing hard-coded legacy palette colors in web source', () => {
    // Existing files are grandfathered at their current count until each color is
    // migrated to palette tokens. All new files start at zero allowed occurrences.
    const pattern = /#(?:0f766e|38b2ac)/gi;
    const regressions: string[] = [];
    for (const file of walkFiles('web/src', ['.ts', '.tsx', '.css'])) {
      const count = [...fs.readFileSync(file, 'utf8').matchAll(pattern)].length;
      const filePath = rel(file);
      const allowed = legacyBrandColorLimit[filePath] ?? 0;
      if (count > allowed) regressions.push(`${filePath}: ${count} > existing limit ${allowed}`);
    }
    expect(regressions).toEqual([]);
  });
});
