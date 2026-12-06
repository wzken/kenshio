const ZH_STOPWORDS = new Set([
  '的', '了', '吗', '呢', '啊', '吧', '呀', '哦', '嘛', '哈',
  '在', '是', '我', '你', '他', '她', '它', '这', '那', '有',
  '就', '都', '也', '很', '和', '与', '着', '过', '把', '被',
  '给', '到', '说', '去', '来', '个', '不', '没', '太',
]);

const wordSegmenter = new Intl.Segmenter('zh', { granularity: 'word' });

/**
 * 短文本分词缓存：召回 query、索引小段落会反复出现在同一次请求里，
 * `Intl.Segmenter` 单次约 40µs，缓存后基本只付一次。
 *
 * 只缓存 ≤256 字符的文本（长消息不进缓存，避免无谓常驻内存）；上限 512 条，FIFO 淘汰。
 */
const SEGMENT_CACHE_MAX = 512;
const SEGMENT_CACHE_MAX_CHARS = 256;
const segmentCache = new Map<string, string>();

const ASCII_RE = /^[\x00-\x7f]*$/;
const ASCII_TOKEN_RE = /[a-z0-9]+/gi;
const WORD_TOKEN_RE = /[\p{L}\p{N}\p{M}\p{Co}]+/gu;

/**
 * Segment mixed Chinese/English text using Node built-in Intl.Segmenter.
 * Filters punctuation and single-character Chinese stopwords, returning space-joined tokens.
 *
 * 两条快路径（行为与逐字符分词一致，只是省掉建 Segmenter 迭代器的开销）：
 * 1. 纯 ASCII（代码、英文、数字、路径）直接按字母数字切分，不需要中文分词器；
 * 2. 相同文本命中缓存。
 */
export function segmentText(text: string): string {
  if (!text || !text.trim()) return '';

  if (ASCII_RE.test(text)) {
    const asciiTokens = text.toLowerCase().match(ASCII_TOKEN_RE);
    return asciiTokens ? asciiTokens.join(' ') : '';
  }

  const cacheable = text.length <= SEGMENT_CACHE_MAX_CHARS;
  if (cacheable) {
    const hit = segmentCache.get(text);
    if (hit !== undefined) return hit;
  }

  const tokens: string[] = [];
  for (const part of wordSegmenter.segment(text)) {
    if (!part.isWordLike) continue;
    // ICU keeps compounds such as foo_bar intact. FTS5 treats punctuation as
    // a separator, so emit independent tokens to keep MATCH queries as ORs.
    for (const token of part.segment.toLowerCase().match(WORD_TOKEN_RE) ?? []) {
      if (!ZH_STOPWORDS.has(token)) tokens.push(token);
    }
  }
  const result = tokens.join(' ');

  if (cacheable) {
    if (segmentCache.size >= SEGMENT_CACHE_MAX) {
      const oldest = segmentCache.keys().next().value;
      if (oldest !== undefined) segmentCache.delete(oldest);
    }
    segmentCache.set(text, result);
  }
  return result;
}

/** 清空分词缓存（测试与内存紧张时使用）。 */
export function clearSegmentCache(): void {
  segmentCache.clear();
}

/** Quote and OR the already-segmented FTS5 terms. */
export function quoteFtsTerms(segmented: string): string {
  const unique = [...new Set(segmented.split(/\s+/).filter(Boolean))].slice(0, 24);
  return unique.map((token) => `"${token.replace(/"/g, '""')}"`).join(' OR ');
}
