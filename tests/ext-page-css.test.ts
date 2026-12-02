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
 * 3. 内联 `<style>` 行数有上限。
 */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const THEME = path.join(REPO_ROOT, 'web', 'public', 'theme.css');
const example = fs.readFileSync(path.join(REPO_ROOT, 'examples', 'ui', 'example-panel.html'), 'utf8');
const INLINE_STYLE_BUDGET = 2;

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

describe('扩展示例页复用 /theme.css 设计系统', () => {
  it('links the shared theme stylesheet', () => {
    expect(example).toMatch(/<link\b[^>]*\brel="stylesheet"[^>]*\bhref="\/theme\.css"/i);
  });

  it('never redefines a class that theme.css already owns', () => {
    const themeClasses = themeClassNames();
    expect(themeClasses.size).toBeGreaterThan(80); // 防止解析失效导致门禁空转
    const offenders = globalRedefinitions(inlineStyle(example), themeClasses);
    expect(offenders, `以下页面全局重定义了 theme.css 的类（会覆盖设计系统）：\n${offenders.join('\n')}`).toEqual([]);
  });

  it('uses design tokens instead of hardcoded colors in page CSS', () => {
    const style = inlineStyle(example);
    const offenders = style.match(/#[0-9a-fA-F]{3,8}\b|\brgba?\(\s*\d/g) ?? [];
    expect(offenders, `页面 CSS 里出现硬编码颜色，请改用 --coss-* 令牌：\n${offenders.join('\n')}`).toEqual([]);
  });

  it('keeps example-specific CSS within the inline style budget', () => {
    const lines = inlineStyle(example).split('\n').filter((line) => line.trim());
    expect(lines.length).toBeLessThanOrEqual(INLINE_STYLE_BUDGET);
  });
});
