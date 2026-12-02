import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * 扩展页 CSS 一致性门禁。
 *
 * 背景：`/theme.css` 里有 76 个 `--coss-*` 令牌 + 101 个 `.k-*` 组件类，
 * 每个扩展页都会自动注入这份样式表。但页面各自又写了一份 `.card`/`.btn`/`.grid`，
 * 既重复又容易和设计系统冲突（同名类互相覆盖）。
 *
 * 三条规则：
 * 1. 每个扩展页必须 link `/theme.css`（否则没有令牌，深色模式也失效）；
 * 2. **禁止重新定义** theme.css 已定义的类名（尤其 `.k-*` 与 `.dark`）；
 * 3. 内联 `<style>` 行数有上限（白名单逐页收紧，迁移一页就调小一页）。
 */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UI_DIR = path.join(REPO_ROOT, 'plugins', 'ui');
const THEME = path.join(REPO_ROOT, 'web', 'public', 'theme.css');

/** 内联样式行数上限：迁移推进后逐页下调，新页面默认 60。 */
const INLINE_STYLE_BUDGET: Record<string, number> = {
  'command-mgr.html': 21,
  'cron.html': 21,
  'iris-memory.html': 7,
  'knowledge-base.html': 41,
  'maintenance.html': 15,
  'mcp-skills.html': 39,
  'media.html': 8,
  'meme.html': 6,
  'memory-wiki.html': 11,
  'observability.html': 27,
  'persona.html': 28,
  'session-rules.html': 27,
  'subagent.html': 40,
  'webchat.html': 155,
};
const DEFAULT_BUDGET = 30;

function themeClassNames(): Set<string> {
  const css = fs.readFileSync(THEME, 'utf8');
  const names = new Set<string>();
  // 只取以类名开头的选择器行，忽略后代/组合选择器里的类（那些是组合用法）
  for (const m of css.matchAll(/^\.([a-zA-Z][a-zA-Z0-9_-]*)\s*[,{]/gm)) names.add(m[1]);
  return names;
}

function inlineStyle(css: string): string {
  const m = /<style>([\s\S]*?)<\/style>/i.exec(css);
  return m ? m[1] : '';
}

/**
 * 只挑"全局重定义"：选择器恰好就是某个 theme 类（可带伪类/属性），
 * 且前面没有页面专属的祖先作用域。
 *
 * `.kb-base-name .k-muted { … }`（在页面容器里微调共享组件）是合法用法，不算冲突；
 * `.k-muted { … }` 这种会全局覆盖设计系统，才是要拦的。
 */
function globalRedefinitions(styleBlock: string, themeClasses: Set<string>): string[] {
  const found = new Set<string>();
  for (const rule of styleBlock.matchAll(/([^{}]+)\{/g)) {
    for (const rawSelector of rule[1].split(',')) {
      const selector = rawSelector.trim();
      const m = /^\.([a-zA-Z][a-zA-Z0-9_-]*)((?:[:,][^{}]*)?)$/.exec(selector);
      if (m && themeClasses.has(m[1])) found.add(m[1]);
    }
  }
  return [...found];
}

const pages = fs.readdirSync(UI_DIR).filter((f) => f.endsWith('.html'));

describe('扩展页复用 /theme.css 设计系统', () => {
  it('links the shared theme stylesheet', () => {
    for (const page of pages) {
      const html = fs.readFileSync(path.join(UI_DIR, page), 'utf8');
      expect(html.includes('href="/theme.css"'), `${page} 缺少 /theme.css`).toBe(true);
    }
  });

  it('never redefines a class that theme.css already owns', () => {
    const themeClasses = themeClassNames();
    expect(themeClasses.size).toBeGreaterThan(80); // 防止解析失效导致门禁空转
    const offenders: string[] = [];
    for (const page of pages) {
      const html = fs.readFileSync(path.join(UI_DIR, page), 'utf8');
      for (const cls of globalRedefinitions(inlineStyle(html), themeClasses)) {
        if (themeClasses.has(cls)) offenders.push(`${page}: .${cls}`);
      }
    }
    expect(offenders, `以下页面全局重定义了 theme.css 的类（会覆盖设计系统）：\n${offenders.join('\n')}`).toEqual([]);
  });

  it('uses design tokens instead of hardcoded colors in page CSS', () => {
    const offenders: string[] = [];
    for (const page of pages) {
      const html = fs.readFileSync(path.join(UI_DIR, page), 'utf8');
      const style = inlineStyle(html);
      // 允许 `#` 出现在选择器/注释里的情况极少，这里只扫声明值中的颜色字面量
      const hex = style.match(/#[0-9a-fA-F]{3,8}\b/g) ?? [];
      const rgba = style.match(/\brgba?\(\s*\d/g) ?? [];
      if (hex.length + rgba.length > 0) offenders.push(`${page}: ${[...hex, ...rgba].join(', ')}`);
    }
    expect(offenders, `页面 CSS 里出现硬编码颜色，请改用 --coss-* 令牌：\n${offenders.join('\n')}`).toEqual([]);
  });

  it('keeps inline page CSS within per-page budget (ratchets down as pages migrate)', () => {
    const over: string[] = [];
    for (const page of pages) {
      const html = fs.readFileSync(path.join(UI_DIR, page), 'utf8');
      const lines = inlineStyle(html).split('\n').length;
      const budget = INLINE_STYLE_BUDGET[page] ?? DEFAULT_BUDGET;
      if (lines > budget) over.push(`${page}: ${lines} > ${budget}`);
    }
    expect(over, `内联样式超预算（迁移该页后可下调 INLINE_STYLE_BUDGET）：\n${over.join('\n')}`).toEqual([]);
  });
});
