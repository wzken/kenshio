import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * 扩展页 Vue 全局检查：`/vendor/vue.global.prod.js` 只暴露 `Vue.*`，
 * 页面里裸调 `createApp(...)` 会直接 ReferenceError（v-cloak 让整页空白）。
 */
const UI_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'plugins', 'ui');

describe('扩展页 Vue 全局', () => {
  it('every page calling createApp declares it via Vue/createApp destructuring', () => {
    const failures: string[] = [];
    for (const file of fs.readdirSync(UI_DIR).filter((name) => name.endsWith('.html'))) {
      const html = fs.readFileSync(path.join(UI_DIR, file), 'utf8');
      if (!/\bcreateApp\s*\(/.test(html)) continue;
      const hasDeclaration =
        /Vue\.createApp\s*\(/.test(html) ||
        /const\s*\{[^}]*\bcreateApp\b[^}]*\}\s*=\s*Vue\b/.test(html) ||
        /const\s+createApp\s*=\s*Vue\.createApp/.test(html) ||
        /window\.createApp\s*=/.test(html);
      if (!hasDeclaration) failures.push(file);
    }
    expect(failures, `这些页面直接调用 createApp 但没声明：${failures.join(', ')}`).toEqual([]);
  });
});
