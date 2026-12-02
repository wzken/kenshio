import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCorpus, parseScenarioLine, validateScenario } from '../../src/eval/scenario.ts';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function validScenario(overrides: Record<string, unknown> = {}) {
  return {
    id: 'smoke/basic-01',
    tier: 'smoke',
    source: 'synthetic',
    session: { chatType: 'group', sessionId: 'group:g01', senderId: 'u01', senderName: '群友A' },
    turns: [{ text: '你好' }],
    expect: { shouldReply: true },
    ...overrides,
  };
}

describe('eval scenario contract', () => {
  it('accepts a minimal valid scenario and rejects malformed ones with readable reasons', () => {
    expect(validateScenario(validScenario())).toEqual({ ok: true, errors: [] });

    const invalid = validateScenario({ id: '', tier: 'nope', source: 'other', session: {}, turns: [], expect: {} });
    expect(invalid.ok).toBe(false);
    expect(invalid.errors.join(' ')).toContain('id 不能为空');
    expect(invalid.errors.join(' ')).toContain('tier 必须是');
    expect(invalid.errors.join(' ')).toContain('turns 至少要有 1 条');
    expect(invalid.errors.join(' ')).toContain('expect 至少要有一个检查项');
  });

  it('accepts per-seed createdAt and rejects non-numeric values', () => {
    const valid = validScenario({
      setup: { memories: [{ content: '群友A 喜欢爬山', createdAt: 1_790_000_000_000 }] },
    });
    expect(validateScenario(valid).ok).toBe(true);
    const invalid = validScenario({ setup: { memories: [{ content: 'x', createdAt: '昨天' }] } });
    expect(validateScenario(invalid).errors.join(' ')).toContain('createdAt 必须是数字');
  });

  it('validates scripted error types and error codes', () => {
    expect(validateScenario(validScenario({ setup: { llmScript: [{ type: 'throw', code: 'SERVER', message: '503' }, { type: 'hang' }] } })).ok).toBe(true);
    const invalid = validateScenario(validScenario({ setup: { llmScript: [{ type: 'unknown', code: 'bad-code', message: 503 }] } }));
    expect(invalid.errors.join(' ')).toContain('.type 无效');
    expect(invalid.errors.join(' ')).toContain('.code 无效');
    expect(invalid.errors.join(' ')).toContain('.message 必须是字符串');
  });

  it('parses jsonl lines, skips comments and reports line numbers on errors', () => {
    expect(parseScenarioLine('', 'a:1')).toBeNull();
    expect(parseScenarioLine('# comment', 'a:1')).toBeNull();
    expect(parseScenarioLine(JSON.stringify(validScenario()), 'a:2')).toMatchObject({ id: 'smoke/basic-01' });
    expect(() => parseScenarioLine('{bad', 'a:3')).toThrow(/a:3: JSON 解析失败/);
    expect(() => parseScenarioLine(JSON.stringify(validScenario({ turns: [] })), 'a:4')).toThrow(/a:4: turns/);
  });

  it('loads a corpus directory and aggregates duplicate ids', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kenshio-eval-corpus-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, 'smoke.jsonl'), `${JSON.stringify(validScenario())}\n${JSON.stringify(validScenario())}\n`);
    const corpus = loadCorpus(dir);
    expect(corpus.scenarios).toHaveLength(2);
    expect(corpus.errors.some((error) => error.includes('场景 id 重复'))).toBe(true);
    expect(loadCorpus(path.join(dir, 'missing')).errors[0]).toContain('语料目录不存在');
  });
});
