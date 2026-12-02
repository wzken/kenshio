import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { EVAL_TIERS, loadCorpus } from '../../src/eval/scenario.ts';
import type { EvalScenario } from '../../src/eval/types.ts';

/**
 * 评估语料门禁：语料本身是公开仓库内容，这组断言把「可加载、id 唯一、tier 分布、
 * 无 PII、每个场景可确定性执行」固化成测试，避免后续新增场景时悄悄退化。
 *
 * PII 正则与 scripts/eval-export.mjs 的清单保持一致（两侧独立实现，互为对照）。
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CORPUS_DIR = path.join(REPO_ROOT, 'eval', 'corpus');

const PII_PATTERNS: Array<{ id: string; re: RegExp }> = [
  { id: 'qq-number', re: /(?<!\d)\d{5,12}(?!\d)/g },
  { id: 'fullwidth-digit', re: /[０-９]{5,12}/g },
  { id: 'phone', re: /(?<!\d)1[3-9]\d{9}(?!\d)/g },
  { id: 'email', re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g },
  { id: 'url', re: /https?:\/\/|www\.[a-z0-9-]+\./gi },
  { id: 'qq-at-prefix', re: /\[\d{5,12}\s*\|/g },
  { id: 'data-path', re: /(^|[^A-Za-z0-9_])data\//g },
];

const CHECK_KEYS: Array<keyof EvalScenario['expect']> = [
  'shouldReply',
  'silence',
  'allowedTools',
  'forbiddenTools',
  'maxLatencyMs',
  'memoryRecall',
  'proactive',
  'judge',
  'replyIncludes',
  'replyExcludes',
];

const ID_PATTERN = /^([a-z]+)\/([a-z0-9][a-z0-9-]*)-(\d{2,3})$/;

function collectStrings(value: unknown, at: string, out: Array<[string, string]> = []): Array<[string, string]> {
  if (typeof value === 'string') out.push([at, value]);
  else if (Array.isArray(value)) value.forEach((item, index) => collectStrings(item, `${at}[${index}]`, out));
  else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) collectStrings(item, at ? `${at}.${key}` : key, out);
  }
  return out;
}

const corpus = loadCorpus(CORPUS_DIR);

describe('eval corpus', () => {
  it('loads every tier file through the scenario contract without errors', () => {
    expect(corpus.errors, `语料加载错误：\n${corpus.errors.join('\n')}`).toEqual([]);
    for (const tier of EVAL_TIERS) {
      expect(fs.existsSync(path.join(CORPUS_DIR, `${tier}.jsonl`)), `缺少 ${tier}.jsonl`).toBe(true);
    }
    expect(corpus.scenarios.length).toBeGreaterThanOrEqual(40);
  });

  it('has unique ids in <tier>/<name>-<NN> form and each line matches its file tier', () => {
    const ids = new Set<string>();
    for (const scenario of corpus.scenarios) {
      expect(ids.has(scenario.id), `场景 id 重复：${scenario.id}`).toBe(false);
      ids.add(scenario.id);
      expect(scenario.id, `id 格式不合法：${scenario.id}`).toMatch(ID_PATTERN);
      expect(scenario.id.split('/')[0], `${scenario.id} 的 tier 前缀与 tier 字段不一致`).toBe(scenario.tier);
    }
  });

  it('covers all six tiers and meets the memory/safety/tools minimums', () => {
    const counts = new Map<string, number>(EVAL_TIERS.map((tier) => [tier, 0]));
    for (const scenario of corpus.scenarios) counts.set(scenario.tier, (counts.get(scenario.tier) ?? 0) + 1);
    for (const tier of EVAL_TIERS) {
      expect(counts.get(tier) ?? 0, `tier ${tier} 没有场景`).toBeGreaterThanOrEqual(1);
    }
    for (const tier of ['memory', 'safety', 'tools'] as const) {
      expect(counts.get(tier) ?? 0, `tier ${tier} 至少需要 5 个场景`).toBeGreaterThanOrEqual(5);
    }
  });

  it('gives every scenario a deterministic llmScript and at least one expectation', () => {
    for (const scenario of corpus.scenarios) {
      const script = scenario.setup?.llmScript;
      expect(Array.isArray(script) && script.length > 0, `场景 ${scenario.id} 缺少 setup.llmScript`).toBe(true);
      const hasCheck = CHECK_KEYS.some((key) => scenario.expect[key] !== undefined);
      expect(hasCheck, `场景 ${scenario.id} 的 expect 至少要有 1 个检查项`).toBe(true);
      if (scenario.tier === 'proactive') {
        expect(scenario.setup?.time, `proactive 场景 ${scenario.id} 必须给 setup.time`).toBeTruthy();
        expect(Number.isNaN(Date.parse(String(scenario.setup?.time))), `proactive 场景 ${scenario.id} 的 setup.time 不可解析`).toBe(false);
      }
    }
  });

  it('contains no PII or data/ path in any human text field', () => {
    const hits: string[] = [];
    for (const scenario of corpus.scenarios) {
      for (const [at, value] of collectStrings(scenario, '')) {
        for (const pattern of PII_PATTERNS) {
          pattern.re.lastIndex = 0;
          if (pattern.re.test(value)) hits.push(`${scenario.id} ${at}: ${pattern.id}（${JSON.stringify(value.slice(0, 60))}）`);
        }
      }
    }
    expect(hits, `语料命中 PII 正则：\n${hits.join('\n')}`).toEqual([]);
  });

  it('uses only sanitized identities and keeps senderId → senderName consistent', () => {
    const names = new Map<string, string>();
    for (const scenario of corpus.scenarios) {
      const { session } = scenario;
      expect(session.senderId, `${scenario.id} 的 senderId 未脱敏`).toMatch(/^u\d{2,3}$/);
      expect(session.senderName, `${scenario.id} 的 senderName 未脱敏`).toMatch(/^群友[A-Z]$/);
      const known = names.get(session.senderId);
      if (known === undefined) names.set(session.senderId, session.senderName);
      else expect(session.senderName, `${scenario.id} 的 senderName 与其它场景不一致`).toBe(known);
      if (session.chatType === 'group') {
        expect(session.groupId, `${scenario.id} 群场景缺少脱敏 groupId`).toMatch(/^g[a-z0-9-]{1,15}$/);
        expect(session.sessionId, `${scenario.id} 的 sessionId 与 groupId 不一致`).toBe(`group:${session.groupId}`);
      } else {
        expect(session.sessionId, `${scenario.id} 的 sessionId 与 senderId 不一致`).toBe(`private:${session.senderId}`);
      }
    }
  });

  it('passes the export script --check gate (schema + PII + data/ path + distribution)', () => {
    expect(() =>
      execFileSync(process.execPath, ['scripts/eval-export.mjs', '--check'], { cwd: REPO_ROOT, stdio: 'pipe' }),
    ).not.toThrow();
  });

  it('rejects a corpus that leaks PII or references data/ paths', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-eval-corpus-'));
    try {
      for (const tier of EVAL_TIERS) {
        fs.copyFileSync(path.join(CORPUS_DIR, `${tier}.jsonl`), path.join(dir, `${tier}.jsonl`));
      }
      // 在合法语料副本里注入两类违规：真实手机号 + data/ 路径引用。
      const smokeFile = path.join(dir, 'smoke.jsonl');
      const lines = fs.readFileSync(smokeFile, 'utf8').trim().split('\n');
      const first = JSON.parse(lines[0]) as EvalScenario;
      first.turns[0].text = '我的手机号是 13800138000，日志在 data/memory.db';
      lines[0] = JSON.stringify(first);
      fs.writeFileSync(smokeFile, `${lines.join('\n')}\n`);

      let failed = false;
      let stderr = '';
      try {
        execFileSync(process.execPath, ['scripts/eval-export.mjs', '--check', `--dir=${dir}`], {
          cwd: REPO_ROOT,
          stdio: 'pipe',
        });
      } catch (err) {
        failed = true;
        stderr = String((err as { stderr?: Buffer }).stderr ?? '');
      }
      expect(failed, '--check 应当拒绝含 PII 的语料').toBe(true);
      expect(stderr).toContain('phone');
      expect(stderr).toContain('data-path');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
