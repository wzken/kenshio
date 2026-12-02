import fs from 'node:fs';
import { describe, expect, it } from 'vitest';

const example = fs.readFileSync(new URL('../examples/ui/example-panel.html', import.meta.url), 'utf8');
const JARGON = /(?<![\w-])(?:vec_status|scope_key|FTS5|RRF|RAG|embedding Profile|KV-Cache)(?![\w-])/gi;
const ACTION_COPY = /(刷新|重试|再试|检查|重新|重来|稍后)/;

function textContent(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

describe('扩展示例页文案：人能看懂、出错有下一步', () => {
  it('has a title and concise explanatory copy', () => {
    expect(example.match(/<h1\b[^>]*\bclass="k-title"[^>]*>([^<]+)<\/h1>/)?.[1]?.trim()).toBeTruthy();
    const descriptions = [...example.matchAll(/<p\b[^>]*\bclass="k-(?:card-)?sub"[^>]*>(.*?)<\/p>/gs)];
    expect(descriptions.length).toBeGreaterThan(0);
    for (const [, content] of descriptions) {
      const copy = textContent(content);
      expect(copy.length).toBeGreaterThan(0);
      expect(copy.length).toBeLessThanOrEqual(48);
    }
  });

  it('keeps internal jargon out of user-visible copy', () => {
    const copy = textContent(example.replace(/<(script|style|code)\b[^>]*>[\s\S]*?<\/\1>/gi, ' '));
    expect(copy).not.toMatch(JARGON);
  });

  it('offers a next step when a request fails', () => {
    const errors = [...example.matchAll(/[`'"]([^`'"\n]*(?:失败|出错|报错)[^`'"\n]*)[`'"]/g)];
    expect(errors.length).toBeGreaterThan(0);
    for (const [, message] of errors) expect(message).toMatch(ACTION_COPY);
  });

  it('has no TODO/FIXME placeholders', () => {
    expect(example).not.toMatch(/TODO|FIXME|XXX/);
  });
});
