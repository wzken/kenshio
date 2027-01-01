import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * 契约文档新鲜度：`docs/PLUGIN-CONTRACT.md` 必须与 `src/sdk.ts` 同步。
 *
 * 背景：给大模型/新接手者看的契约文档如果手写，几轮之后一定腐烂；
 * 这里让 `scripts/gen-plugin-contract.mjs` 从 AST 生成，再由本测试兜住"改了契约忘了更新文档"。
 */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DOC = path.join(REPO_ROOT, 'docs', 'PLUGIN-CONTRACT.md');

describe('plugin contract doc', () => {
  it('is in sync with src/sdk.ts', () => {
    expect(fs.existsSync(DOC), '缺少 docs/PLUGIN-CONTRACT.md，请运行 npm run docs:contract').toBe(true);
    let ok = true;
    let stderr = '';
    try {
      execFileSync('node', ['scripts/gen-plugin-contract.mjs', '--check'], { cwd: REPO_ROOT, stdio: 'pipe' });
    } catch (err) {
      ok = false;
      stderr = String((err as { stderr?: Buffer }).stderr ?? '');
    }
    expect(ok, `契约文档与源码不同步：运行 npm run docs:contract\n${stderr}`).toBe(true);
  });

  it('covers every service and event exposed to plugins', () => {
    const doc = fs.readFileSync(DOC, 'utf8');
    for (const must of ['#kenshio/sdk', 'ctx.pipeline', 'registerTool', 'bot/message-observe', 'bot/prepare-context', 'tools/pre-execute', 'tools/guard']) {
      expect(doc, `契约速查缺少 ${must}`).toContain(must);
    }
  });
});

describe('examples/ 示例插件', () => {
  it('示例目录存在且被纳入类型检查（不再限制行数）', () => {
    const dir = path.join(REPO_ROOT, 'examples');
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.ts'));
    expect(files.length).toBeGreaterThanOrEqual(3);
  });

  it('示例被纳入类型检查（tsconfig include 覆盖 examples/**）', () => {
    const tsconfig = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'tsconfig.json'), 'utf8')) as { include: string[] };
    expect(tsconfig.include).toContain('examples/**/*.ts');
  });
});


describe('CLEAN-03 v2 覆盖门禁与架构文档', () => {
  it('CLEAN-03: check-test-coverage 覆盖 ledger/engine/runtime/studio/eval 且 100% 达标', () => {
    const script = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'check-test-coverage.mjs'), 'utf8');
    for (const dir of ['src/ledger', 'src/engine', 'src/runtime', 'src/studio', 'src/eval']) {
      expect(script, `覆盖率脚本未覆盖 ${dir}`).toContain(dir);
    }
    const result = spawnSync(process.execPath, ['scripts/check-test-coverage.mjs', '--strict'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).not.toContain('缺少测试引用');
  });

  it('CLEAN-03: PLUGIN-CONTRACT 与 CONTRACT_VERSION=3 同步，v2 架构总览存在且路径一致', () => {
    const contracts = fs.readFileSync(path.join(REPO_ROOT, 'src', 'contracts.ts'), 'utf8');
    expect(contracts).toContain('export const CONTRACT_VERSION = 3');
    expect(fs.existsSync(DOC), '缺少 docs/PLUGIN-CONTRACT.md').toBe(true);
    const arch = path.join(REPO_ROOT, 'docs', 'ARCHITECTURE.md');
    expect(fs.existsSync(arch), '缺少 docs/ARCHITECTURE.md').toBe(true);
    const archDoc = fs.readFileSync(arch, 'utf8');
    for (const token of ['src/ledger', 'src/engine', 'src/runtime', 'src/studio', 'src/eval']) {
      expect(archDoc, `架构总览未描述 ${token}`).toContain(token);
    }
  });
});
