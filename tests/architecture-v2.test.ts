import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CRASH_THRESHOLD,
  createInitialState,
  decide,
  EXIT_OK,
  EXIT_RESTART,
  HEALTHY_UPTIME_MS,
} from '../boot-state-machine.mjs';
import { listPluginTargets } from '../src/plugins/webui/plugin-targets.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGINS_ROOT = path.join(REPO_ROOT, 'plugins');
const CORE_DIRS = ['src/ledger/', 'src/engine/', 'src/runtime/', 'src/studio/'];

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

const rel = (file: string) => path.relative(REPO_ROOT, file).split(path.sep).join('/');

describe('ISOL-02 架构静态门禁与 Boot 兼容', () => {
  it('ISOL-02: 真实业务插件无核心内部导入 / cordis 直引（不再限制单文件行数）', () => {
    const violations: string[] = [];
    for (const file of walk(PLUGINS_ROOT)) {
      const source = fs.readFileSync(file, 'utf8');
      if (/from\s+['"]@deepseek-ai\/cordis['"]|require\(\s*['"]@deepseek-ai\/cordis['"]\s*\)/.test(source)) {
        violations.push(`${rel(file)} 直接导入 @deepseek-ai/cordis`);
      }
      for (const match of source.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)) {
        const spec = match[1] ?? '';
        const resolved = spec.startsWith('.')
          ? path.relative(REPO_ROOT, path.resolve(path.dirname(file), spec)).split(path.sep).join('/')
          : spec;
        if (CORE_DIRS.some((prefix) => resolved.startsWith(prefix))) {
          violations.push(`${rel(file)} 深引内核实现 ${spec}`);
        }
        if (/^src\/(ledger|engine|runtime|studio)\//.test(resolved)) {
          violations.push(`${rel(file)} 深引内核实现 ${spec}`);
        }
      }
    }
    expect(violations, violations.join('; ')).toEqual([]);
  });

  it('ISOL-02: 禁止在 db.transaction 内执行 vec0 DDL（核心与业务插件全扫）', () => {
    const violations: string[] = [];
    const roots = [
      ...['ledger', 'runtime', 'engine', 'studio'].map((dir) => path.join(REPO_ROOT, 'src', dir)),
      PLUGINS_ROOT,
    ];
    const files = roots.flatMap((root) => (fs.existsSync(root) ? walk(root) : []));
    for (const file of files) {
      const source = fs.readFileSync(file, 'utf8');
      if (!/USING\s+vec0/i.test(source)) continue;
      // 业务插件中任何 vec0 DDL 都必须在事务外；按最近的控制语句判断事务块。
      const vecIndex = source.search(/USING\s+vec0/i);
      const before = source.slice(Math.max(0, vecIndex - 1200), vecIndex);
      const lastTransaction = before.lastIndexOf('db.transaction');
      const lastClose = before.lastIndexOf('});');
      if (lastTransaction > lastClose) {
        violations.push(`${rel(file)} 事务内出现 vec0 DDL`);
      }
    }
    expect(violations, violations.join('; ')).toEqual([]);
  });

  it('ISOL-02: boot-state-machine 退出码 0/42 与崩溃安全模式', () => {
    const clean = decide(createInitialState(), { exitCode: EXIT_OK, uptimeMs: 100 });
    expect(EXIT_OK).toBe(0);
    expect(clean.action).toBe('exit');

    const restart = decide(createInitialState(), {
      exitCode: EXIT_RESTART,
      uptimeMs: HEALTHY_UPTIME_MS,
    });
    expect(EXIT_RESTART).toBe(42);
    expect(restart.action).toBe('restart');

    let state = createInitialState();
    for (let i = 0; i < CRASH_THRESHOLD; i += 1) {
      const decision = decide(state, { exitCode: 1, uptimeMs: 1000 });
      state = decision.nextState;
    }
    expect(state.safeMode).toBe(true);
  });
});


const V1_REMOVED_PATHS = [
  'plugins/memory-iris',
  'plugins/ui/iris-memory.html',
  'plugins/ui/iris-memory.assets',
  'plugins/ext-memory-wiki.ts',
  'plugins/ui/memory-wiki.html',
  'plugins/ext-persona.ts',
  'plugins/ui/persona.html',
  'plugins/ext-media',
  'plugins/ui/media.html',
  'plugins/ext-meme',
  'plugins/ui/meme.html',
  'plugins/ui/meme.assets',
  'plugins/ext-asr.ts',
  'plugins/ext-proactive',
  'src/plugins/pipeline',
  'src/plugins/pipeline.ts',
  'src/plugins/heuristic-context.ts',
  'src/plugins/chat-gate.ts',
  'src/plugins/content-safety.ts',
  'src/engine/pipeline-compat',
  'src/engine/pipeline-compat.ts',
  '_legacy_v1',
] as const;

const V1_REMOVED_TESTS = [
  'tests/memory-admin-data.test.ts',
  'tests/memory-alias-recall.test.ts',
  'tests/memory-entity-normalize.test.ts',
  'tests/memory-iris-console.test.ts',
  'tests/memory-iris-format.test.ts',
  'tests/memory-iris-gaps.test.ts',
  'tests/memory-iris.test.ts',
  'tests/memory-message-archive.test.ts',
  'tests/memory-pattern.test.ts',
  'tests/memory-profile.test.ts',
  'tests/memory-supersede.test.ts',
  'tests/ext-memory-wiki.test.ts',
  'tests/heuristic-context.test.ts',
  'tests/chat-gate.test.ts',
  'tests/content-safety.test.ts',
  'tests/conversation-store.test.ts',
  'tests/pipeline.test.ts',
  'tests/tool-interception.test.ts',
  'tests/session-commands.test.ts',
  'tests/plugins/ext-asr.test.ts',
  'tests/plugins/ext-media.test.ts',
  'tests/plugins/ext-meme.test.ts',
  'tests/plugins/ext-meme-parity.test.ts',
  'tests/plugins/ext-proactive.test.ts',
  'tests/plugins/ext-proactive-decide.test.ts',
  'tests/plugins/ext-proactive-gate.test.ts',
  'tests/plugins/ext-proactive-thread.test.ts',
  'tests/ext-proactive-feedback.test.ts',
  'tests/ext-proactive-value.test.ts',
  'tests/plugins/m2-plugins.test.ts',
  'tests/privacy.test.ts',
] as const;

const V1_SOURCE_PATTERNS = [
  'plugins/memory-iris',
  'memory-iris',
  'plugins/ext-memory-wiki',
  'plugins/ext-persona.ts',
  'plugins/ext-media',
  'plugins/ext-meme',
  'plugins/ext-asr',
  'plugins/ext-proactive',
  'src/plugins/pipeline',
  'src/plugins/heuristic-context',
  'src/plugins/chat-gate',
  'src/plugins/content-safety',
] as const;

const V1_DEAD_SYMBOLS = [
  'pipeline.filter',
  'ConversationStore',
  'iris-memory',
  'personas.json',
  // v2.1.11：v1 执行链与双轨兼容层的物理残留（文档/deny-list 允许作为禁止词出现，源码里必须归零）。
  'pipeline-compat',
  'bot/reply-committed',
  'history-store',
  'conversation_messages',
  'message_archive',
] as const;

describe('CLEAN-01 v1 清场门禁', () => {
  it('CLEAN-01: 全部 v1 废弃源码、页面、资产、测试与 _legacy_v1 已不存在', () => {
    const present = [...V1_REMOVED_PATHS, ...V1_REMOVED_TESTS].filter((rel) =>
      fs.existsSync(path.join(REPO_ROOT, rel)),
    );
    expect(present, `仍存在 v1 废弃路径：${present.join(', ')}`).toEqual([]);
  });

  it('CLEAN-01: src/plugins 无 v1 模块/死符号引用，架构豁免也移除 memory-iris', () => {
    const offenders: string[] = [];
    const files = [
      ...walk(path.join(REPO_ROOT, 'src')),
      ...walk(path.join(REPO_ROOT, 'plugins')),
    ];
    for (const file of files) {
      const source = fs.readFileSync(file, 'utf8');
      for (const pattern of V1_SOURCE_PATTERNS) {
        if (source.includes(pattern)) offenders.push(`${rel(file)} 引用 ${pattern}`);
      }
      for (const symbol of V1_DEAD_SYMBOLS) {
        if (source.includes(symbol)) offenders.push(`${rel(file)} 残留 ${symbol}`);
      }
    }
    const architecture = fs.readFileSync(path.join(REPO_ROOT, 'tests', 'architecture.test.ts'), 'utf8');
    if (architecture.includes('memory-iris')) offenders.push('tests/architecture.test.ts 仍保留 memory-iris 豁免');
    expect(offenders, offenders.join('; ')).toEqual([]);
  });

  it('CLEAN-01: kernel 完整装配 v2 服务栈且 smoke 冷启退出 0', () => {
    const kernel = fs.readFileSync(path.join(REPO_ROOT, 'src', 'kernel.ts'), 'utf8');
    const expectedOrder = [
      'await ctx.plugin(lifecyclePlugin',
      'await ctx.plugin(storageSqlitePlugin',
      'await ctx.plugin(llmRouterPlugin',
      'await ctx.plugin(embedBuiltinPlugin',
      "ctx.provide('cognitive'",
      "ctx.provide('platform'",
      "ctx.provide('media'",
      "ctx.provide('workingMemory'",
      "ctx.provide('recall'",
      "ctx.provide('distiller'",
      "ctx.provide('graph'",
      "ctx.provide('actor'",
      "ctx.provide('proactive'",
      'await ctx.plugin(onebotAdapterPlugin',
      'await ctx.plugin(webuiPlugin',
    ];
    const positions = expectedOrder.map((token) => kernel.indexOf(token));
    expect(positions.every((position) => position >= 0), `kernel 缺少 v2 装配：${expectedOrder.filter((_, index) => positions[index] < 0).join(', ')}`).toBe(true);
    expect([...positions].sort((a, b) => a - b), 'kernel v2 装配顺序不符').toEqual(positions);
    expect(kernel).toContain('governancePlugin');
    expect(kernel).toContain('studio/http.ts');
    for (const service of ['cognitive', 'platform', 'media', 'workingMemory', 'recall', 'distiller', 'graph', 'actor', 'proactive']) {
      expect(kernel, `kernel 未 provide ${service}`).toContain(`ctx.provide('${service}'`);
    }

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-clean-smoke-'));
    try {
      fs.mkdirSync(path.join(root, 'data'), { recursive: true });
      fs.mkdirSync(path.join(root, 'plugins'), { recursive: true });
      const res = spawnSync(process.execPath, ['src/kernel.ts'], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          KENSHIO_SAFE_MODE: '1',
          KENSHIO_ROOT_DIR: root,
          KENSHIO_WEBUI_PORT: '0',
          KENSHIO_SMOKE_EXIT: '1',
        },
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout).toContain('Kenshio started');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('CLEAN-01 非安全模式冷启', () => {
  it('CLEAN-01: 非安全模式加载全部保留业务插件，全部 running 且 0 failed', () => {
    // Keep the isolated copies in the package so Node resolves #kenshio/sdk and dependencies.
    const cacheDir = path.join(fs.realpathSync(REPO_ROOT), 'data', 'cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    expect(fs.realpathSync(cacheDir)).toBe(cacheDir);
    const root = fs.mkdtempSync(path.join(cacheDir, 'kenshio-clean-full-smoke-'));
    try {
      const pluginsDir = path.join(root, 'plugins');
      fs.mkdirSync(pluginsDir);
      const targets = listPluginTargets(PLUGINS_ROOT);
      for (const target of targets) {
        const entry = path.join(PLUGINS_ROOT, target.relPath);
        expect(fs.lstatSync(entry).isFile(), `${target.relPath} must be a regular file`).toBe(true);
        if (target.kind === 'file') {
          fs.copyFileSync(entry, path.join(pluginsDir, target.relPath));
        } else {
          fs.cpSync(path.join(PLUGINS_ROOT, target.id), path.join(pluginsDir, target.id), {
            recursive: true,
            filter(source) {
              const name = path.basename(source);
              const stat = fs.lstatSync(source);
              return !name.startsWith('.') && name !== 'node_modules' && (stat.isDirectory() || stat.isFile());
            },
          });
        }
      }
      const res = spawnSync(process.execPath, ['src/kernel.ts'], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          KENSHIO_SAFE_MODE: '0',
          KENSHIO_ROOT_DIR: root,
          KENSHIO_WEBUI_PORT: '0',
          KENSHIO_SMOKE_EXIT: '1',
        },
        encoding: 'utf8',
        timeout: 45_000,
      });
      expect(res.status, res.stderr).toBe(0);
      const line = res.stdout.split('\n').find((item) => item.startsWith('[kernel-smoke]'));
      expect(line, res.stderr).toBeTruthy();
      const report = JSON.parse(line!.slice('[kernel-smoke] '.length)) as { plugins: Array<{ id: string; status: string }> };
      expect(targets.length).toBeGreaterThanOrEqual(17);
      expect(report.plugins.map((plugin) => plugin.id)).not.toContain('evolver-pi');
      expect(report.plugins.sort((a, b) => a.id.localeCompare(b.id))).toEqual(
        targets.map(({ id }) => ({ id, status: 'running' })),
      );
      expect(res.stderr).not.toContain('pending');
    } finally {
      expect(fs.realpathSync(root)).toBe(root);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
