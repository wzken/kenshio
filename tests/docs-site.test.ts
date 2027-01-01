/// <reference types="vite/client" />
import { describe, expect, it } from 'vitest';
import { ALL_DOCS, docHref, getDocBySlug, searchDocs } from '../docs-site/src/docs.ts';

describe('Documentation navigation', () => {
  it('resolves guide and top-level Markdown from their respective source directories', () => {
    const webui = getDocBySlug('webui');
    const faq = getDocBySlug('faq');
    expect(docHref(webui, './platform-telegram.md')).toBe('#platform-telegram');
    expect(docHref(webui, '../FAQ.md')).toBe('#faq');
    expect(docHref(faq, 'guide/webui.md#首次登录')).toBe('#webui/' + encodeURIComponent('首次登录'));
    expect(docHref(faq, '#启动与登录')).toBe('#faq/' + encodeURIComponent('启动与登录'));
    expect(searchDocs('Telegram').some(hit => hit.slug === 'platform-telegram')).toBe(true);
  });

  it('keeps references outside the site on GitHub and excludes non-web protocols', () => {
    const page = getDocBySlug('webui');
    expect(docHref(page, '../../examples/')).toBe('https://github.com/wzken/kenshio/tree/main/examples/');
    expect(docHref(page, '../changes/strict-ops.md')).toBe('https://github.com/wzken/kenshio/blob/main/docs/changes/strict-ops.md');
    expect(docHref(page, 'https://example.org')).toBe('https://example.org');
    expect(docHref(page, 'file:///sample')).toBeUndefined();
  });

  it('keeps embedded documentation and section links reachable', () => {
    expect(new Set(ALL_DOCS.map(page => page.slug)).size).toBe(ALL_DOCS.length);
    for (const page of ALL_DOCS) {
      const prose = page.markdown.replace(/```[\s\S]*?```/g, '');
      for (const [, dest] of prose.matchAll(/\]\(([^)]+)\)/g)) {
        const href = docHref(page, dest);
        expect(href, `${page.source}: ${dest}`).toBeDefined();
        if (!href?.startsWith('#')) continue;
        const [slug, fragment] = href.slice(1).split('/');
        const target = getDocBySlug(slug);
        expect(target.slug).toBe(slug);
        if (fragment) expect(target.headings.map(h => h.id), dest).toContain(decodeURIComponent(fragment));
      }
    }
  });
});
