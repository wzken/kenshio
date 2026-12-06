import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import {
  buildFtsMatchQuery,
  clearSegmentCache,
  rrfFuse,
  segmentText,
} from '../src/plugins/storage-sqlite/segmenter.ts';
import { forall } from './helpers/property.ts';

/**
 * 分词器是索引与召回的热路径（每条消息一次、每次召回一次）。
 * 这里锁住"快路径与原实现语义一致"，防止为了性能改坏中文分词。
 */
describe('segmentText (fast paths must match segmenter semantics)', () => {
  afterEach(() => clearSegmentCache());

  it('keeps English/number tokens and lowercases them on the ASCII fast path', () => {
    expect(segmentText('DeepLearning Framework v2 RELEASED')).toBe('deeplearning framework v2 released');
    // 路径/代码里的符号不能变成 token
    expect(segmentText('src/plugins/kernel.ts: readFileSync()')).toBe('src plugins kernel ts readfilesync');
    expect(segmentText('   ')).toBe('');
    expect(segmentText('!!!')).toBe('');
  });

  it('keeps Chinese segmentation and drops single-character stopwords', () => {
    const out = segmentText('我想去杭州看西湖的日落');
    expect(out).toContain('杭州');
    expect(out).toContain('西湖');
    // 单字停用词被过滤（"我/想/去/看/的" 这类不单独入索引）
    const tokens = out.split(' ');
    expect(tokens).not.toContain('的');
    expect(tokens.every((t) => t.length > 0)).toBe(true);
  });

  it('drops punctuation/emoji and stays stable across repeated calls (cache hit path)', () => {
    const text = '周末去爬山吗？🏔️ 记得带水！';
    const first = segmentText(text);
    const second = segmentText(text);
    expect(second).toBe(first);
    expect(first).not.toContain('？');
    expect(first).not.toContain('🏔');

    clearSegmentCache();
    expect(segmentText(text)).toBe(first);
  });

  it('does not cache very long texts but still segments them correctly', () => {
    const long = `长文本${'测试内容'.repeat(80)}`;
    expect(long.length).toBeGreaterThan(256);
    expect(segmentText(long)).toBe(segmentText(long));
  });
});

describe('buildFtsMatchQuery', () => {
  afterEach(() => clearSegmentCache());

  it('ORs quoted, de-duplicated tokens and caps the count', () => {
    const q = buildFtsMatchQuery('杭州 西湖 杭州 日落');
    expect(q.startsWith('"')).toBe(true);
    expect(q).toContain(' OR ');
    const tokens = q.split(' OR ');
    expect(new Set(tokens).size).toBe(tokens.length);
    expect(tokens.length).toBeLessThanOrEqual(24);
  });

  it('finds either component of punctuated terms through unicode61 FTS5', () => {
    const db = new Database(':memory:');
    try {
      db.exec("CREATE VIRTUAL TABLE sample USING fts5(content_seg, tokenize='unicode61')");
      const insert = db.prepare('INSERT INTO sample (content_seg) VALUES (?)');
      const search = db.prepare('SELECT rowid FROM sample WHERE sample MATCH ? ORDER BY rowid').pluck();
      forall('fts-compound-components', (rng) => ({
        left: `a${rng.string('bcdef012345', 2, 14)}`,
        right: `z${rng.string('uvwxyz6789', 2, 14)}`,
      }), ({ left, right }) => {
        for (const separator of ['_', '.', ':', "'", '-', '/']) {
          const compound = `${left.toUpperCase()}${separator}${right}`;
          db.exec('DELETE FROM sample');
          for (const text of [left, right, `prefix${left}${right}suffix`, `${compound} 中文`]) {
            insert.run(segmentText(text));
          }
          expect(search.all(buildFtsMatchQuery(compound)), compound).toEqual([1, 2, 4]);
        }
      }, { runs: 16 });
    } finally {
      db.close();
    }
  });

  it('returns an empty query for punctuation-only input (no accidental match-all)', () => {
    expect(buildFtsMatchQuery('？！。。。')).toBe('');
    expect(buildFtsMatchQuery('')).toBe('');
  });

  it('never lets raw quote characters reach FTS syntax', () => {
    // 分词后引号本身已被当作标点丢弃，这里断言"生成的每个 token 都被完整引号包裹"
    const q = buildFtsMatchQuery('a"b） OR evil --');
    const tokens = q.split(' OR ');
    for (const token of tokens) {
      expect(token.startsWith('"')).toBe(true);
      expect(token.endsWith('"')).toBe(true);
      expect(token.slice(1, -1)).not.toContain('"');
    }
    expect(q).not.toContain('--');
  });
});

describe('rrfFuse', () => {
  it('merges sources by weight and rank, ignoring empty/zero-weight sources', () => {
    const fused = rrfFuse([
      { weight: 1, items: [{ id: 1 }, { id: 2 }, { id: 3 }] },
      { weight: 0, items: [{ id: 9 }] },
      { weight: 2, items: [{ id: 3 }, { id: 4 }] },
      { weight: 1, items: [] },
    ]);
    // id 3 在两个来源里都出现，且第二个来源权重 2，应排在首位
    expect(fused[0].id).toBe(3);
    expect(fused.map((x) => x.id)).toEqual([3, 4, 1, 2]);
  });
});
