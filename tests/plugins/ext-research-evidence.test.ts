import { describe, expect, it, vi } from 'vitest';
import { collectEvidence, compareEvidence } from '../../plugins/ext-research/evidence.ts';
import { runDeepResearch, type ResearchOptions } from '../../plugins/ext-research/tools.ts';
import { selectedUploads } from '../../web/src/views/extensions/research-import.ts';

const hit = (url: string, snippet = '', engine = 'A') => ({ title: '资料', query: '不导入的查询', engine, url, snippet });
const rows = [
  hit('https://a.example/news?utm_medium=test&v=1#part', '同比增长 15%'),
  hit('https://a.example/news?v=1', '同比增长 15%', 'B'),
  hit('https://a.example/second', '其他资料'.repeat(20)),
  hit('https://copy.example/second', '其他资料'.repeat(20)),
  hit('https://b.example/post', '同比增长 12%', 'B'),
  hit('http://127.0.0.1/'), hit('file:///home/'), hit('https://user:password@bad.example'),
];

describe('research evidence', () => {
  it('merges URL variants, excludes unsafe links and duplicates, and diversifies before truncation', () => {
    const sources = collectEvidence(rows, 8);
    expect(sources.map((s) => s.host)).toEqual(['a.example', 'b.example', 'a.example']);
    expect(sources[0]).toMatchObject({ engines: ['A', 'B'], url: rows[0]!.url });
    expect(compareEvidence(sources)[0]).toMatch(/\[1\] 与 \[2\].*15%.*12%.*核对/);
    expect(compareEvidence([sources[0]!, sources[2]!])[0]).toContain('无法跨站比对');
  });

  it('flags shared wording without counting repeated excerpts as corroboration', () => {
    const shared = '该通知适用于已经完成登记的本地企业。';
    const material = collectEvidence([hit('https://a.example/', `${shared}附表甲`), hit('https://b.example/', `${shared}附表乙`)], 2);
    expect(compareEvidence(material)[0]).toContain('可能存在转载');
  });

  it('does not allow a long first result set to crowd out another engine', async () => {
    const lead = Array.from({ length: 12 }, (_, n) => hit(`https://site-${n}.example/`, `摘要 ${n}`));
    const result = await runDeepResearch({
      question: '问题', sessionId: 'test', maxQueries: 2, maxPages: 2, pageMaxChars: 500, totalBudgetMs: 20_000,
      search: async (_, { unusedOnly }) => unusedOnly ? [hit('https://other.example/', '另一来源', 'B')] : lead,
      fetchPage: async (url) => ({ title: '原文', content: url }),
    });
    expect(result.sources[1]).toMatchObject({ host: 'other.example', read: true, engines: ['B'] });
  });

  it('does not forward the question, model answer, query, or unselected documents to knowledge upload', () => {
    const report = { id: 'r', question: '不要上传', summary: '不要上传', sources: collectEvidence(rows, 8) };
    const base = { id: 3, scopeKey: 'onebot:group:1', visibility: 'group_shared', name: '群资料' };
    expect(selectedUploads(report, base, [1], false)).toEqual([]);
    expect(selectedUploads(report, base, [], true)).toEqual([]);
    expect(selectedUploads(report, { ...base, scopeKey: '' }, [1], true)).toEqual([]);
    const uploads = selectedUploads(report, base, [1, 1], true);
    expect(uploads).toMatchObject([{ index: 1, body: { baseId: 3, scopeKey: base.scopeKey, sourceUrl: 'https://b.example/post', content: expect.stringContaining('同比增长 12%') } }]);
    expect(JSON.stringify(uploads)).not.toMatch(/不要上传|不导入的查询|a\.example|15%/);
  });

  it('limits page reads, falls back to auditable excerpts on invalid citations and skips exhausted budgets', async () => {
    const search = vi.fn(async () => rows);
    const fetchPage = vi.fn(async () => ({ title: '原文', content: '正文'.repeat(1000) }));
    const opts: ResearchOptions = {
      question: '问题', search, fetchPage, llm: { chat: async () => ({ text: '捏造引用 [99]' }) },
      sessionId: 'test', maxQueries: 1, maxPages: 1, pageMaxChars: 500, totalBudgetMs: 20_000,
    };
    const result = await runDeepResearch(opts);
    expect(result.sources[0]?.excerpt.length).toBe(500);
    expect(result.answer).not.toContain('捏造引用');
    expect(result.answer).toContain('原始摘录');
    expect((await runDeepResearch({ ...opts, totalBudgetMs: 5 })).sources).toEqual([]);
    expect(fetchPage).toHaveBeenCalledOnce();
    expect(search).toHaveBeenCalledOnce();
  });
});
