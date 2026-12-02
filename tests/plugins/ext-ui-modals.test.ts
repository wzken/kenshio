import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { EXT_BRIDGE_SCRIPT } from '../../src/plugins/webui/ext-bridge.ts';

/**
 * P0 回归门禁：扩展页二次确认 / 输入框必须走 bridge 页内弹窗。
 *
 * 背景：扩展页跑在严格 sandbox 的 iframe 里
 * （`sandbox="allow-scripts allow-forms allow-downloads"`，**不含** allow-modals）。
 * 在这种 iframe 里浏览器会静默忽略原生 `window.confirm` / `window.prompt`：
 * confirm 直接返回 false、prompt 直接返回 null，页面表现为"按钮点了没反应"。
 * 人格审批、QQ 申请审批、各种删除动作曾因此全部点不动（v2.1.3 P0）。
 *
 * 修复方式：bridge 提供 `KenshioBridge.confirm()` / `KenshioBridge.prompt()`
 * 的页内异步弹窗。这里用静态扫描守住三件事：
 * 1. 扩展页里不再出现任何裸 `confirm(` / `prompt(` 调用；
 * 2. 仍在使用 Vue 扩展页的页面确实改用 bridge，且调用点数量不缩水；
 * 3. 注入脚本本身能编译（模板字符串转义写错会直接让所有扩展页脚本白屏）。
 *
 * 这些页面是纯静态 HTML + 浏览器内 Vue，没有构建期类型，也没有 DOM 环境可执行，
 * 因此源码门禁是唯一能长期防回退的手段。
 */

const UI_DIR = path.resolve('plugins', 'ui');
const THEME_CSS = path.resolve('web', 'public', 'theme.css');
const BRIDGE_TS = path.resolve('src', 'plugins', 'webui', 'ext-bridge.ts');
const APP_TSX = path.resolve('web', 'src', 'App.tsx');

/** P4.2 已迁入 React 内置视图的旧 Vue 页面。 */
const MIGRATED_PAGES = [
  'cron.html',
  'knowledge-base.html',
  'persona-center.html',
  'qq-social.html',
  'research.html',
  'subagent.html',
];

/**
 * 裸调用检测（四条都要过）。
 *
 * `KenshioBridge.confirm(` 前面是 `.`，不会被 `[^.\w]` 放行，因此不会误报；
 * 反过来 `window.confirm(` 同时被字面量与通用规则命中，属预期（保留双保险）。
 */
const BARE_DIALOG_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: 'window.confirm', re: /\bwindow\.confirm\s*\(/ },
  { label: 'window.prompt', re: /\bwindow\.prompt\s*\(/ },
  { label: 'confirm', re: /(^|[^.\w])confirm\s*\(/m },
  { label: 'prompt', re: /(^|[^.\w])prompt\s*\(/m },
];

function read(file: string): string {
  return fs.readFileSync(file, 'utf8');
}

function uiPageNames(): string[] {
  return fs.readdirSync(UI_DIR).filter((name) => name.endsWith('.html')).sort();
}

describe('扩展页页内弹窗（P0：sandbox 下原生 confirm/prompt 静默失效）', () => {
  it('UI-MODAL-01: 所有扩展页零裸 confirm(/prompt( 调用', () => {
    const offenders: string[] = [];
    for (const page of uiPageNames()) {
      const html = read(path.join(UI_DIR, page));
      const lines = html.split('\n');
      for (const { label, re } of BARE_DIALOG_PATTERNS) {
        lines.forEach((line, index) => {
          if (re.test(line)) offenders.push(`${page}:${index + 1} 命中 ${label} -> ${line.trim()}`);
        });
      }
    }
    expect(offenders, `这些页面仍在使用原生弹窗（sandbox 下会静默失效）：\n${offenders.join('\n')}`).toEqual([]);
  });

  it('UI-MODAL-02: 六个人格/QQ/调度旧 Vue 页已清理并迁入 React 内置视图', () => {
    for (const page of MIGRATED_PAGES) {
      expect(fs.existsSync(path.join(UI_DIR, page)), `${page} 应已删除`).toBe(false);
    }
    const views = [
      'CronView.tsx',
      'KnowledgeBaseView.tsx',
      'PersonaCenterView.tsx',
      'QqSocialView.tsx',
      'ResearchView.tsx',
      'SubagentView.tsx',
    ];
    for (const view of views) {
      const file = path.resolve('web', 'src', 'views', 'extensions', view);
      expect(fs.existsSync(file), `${view} 应存在`).toBe(true);
      const source = read(file);
      expect(source).not.toMatch(/\bwindow\.(confirm|prompt)\s*\(/);
    }
  });

  it('UI-MODAL-04: bridge 暴露 confirm(options)/prompt(options)，且只用 textContent 写入文案', () => {
    const source = read(BRIDGE_TS);
    expect(source).toContain('confirm(options)');
    expect(source).toContain('prompt(options)');
    // 防 XSS：文案只能 textContent 赋值，绝不允许把 message 拼进 HTML。
    expect(source).toContain('textContent');
    expect(source).not.toContain('innerHTML');
    // 行为契约的关键锚点：role/aria、Esc、遮罩点击、滚动与焦点恢复。
    for (const anchor of [
      "k-backdrop k-bridge-dialog",
      "setAttribute('role', 'dialog')",
      "setAttribute('aria-modal', 'true')",
      "'aria-labelledby'",
      "'Escape'",
      'body.style.overflow',
      'bridge dialog unavailable',
    ]) {
      expect(source, `ext-bridge 缺少 ${anchor}`).toContain(anchor);
    }
  });

  it('UI-MODAL-05: 注入脚本能被 JS 引擎解析（模板字符串转义自检）', () => {
    // EXT_BRIDGE_SCRIPT 是模板字符串里的 IIFE：反斜杠写成 `\\`、内部禁止反引号与 ${}。
    // 任何一处转义写错，浏览器会在这里等价地报 SyntaxError（线上则是全部扩展页白屏）。
    expect(() => new vm.Script(EXT_BRIDGE_SCRIPT)).not.toThrow();
    expect(EXT_BRIDGE_SCRIPT).toContain('openBridgeDialog');
    expect(EXT_BRIDGE_SCRIPT).toContain('KenshioBridge');
    // 运行时脚本里同样不允许出现 HTML 拼接。
    expect(EXT_BRIDGE_SCRIPT).not.toContain('innerHTML');
  });

  it('UI-MODAL-06: theme.css 提供 .k-bridge-dialog 样式且不含硬编码色值', () => {
    const css = read(THEME_CSS);
    expect(css).toContain('.k-bridge-dialog');
    for (const cls of ['.k-bridge-message', '.k-bridge-input', '.k-bridge-actions', '.k-bridge-hint']) {
      expect(css, `theme.css 缺少 ${cls}`).toContain(cls);
    }
    // 只取 bridge 弹窗自己的规则块切片，避免误伤 theme.css 顶部的 --coss-* 令牌定义。
    const bridgeRules = css.match(/[^{}]*\.k-bridge-dialog[^{}]*\{[^}]*\}/g) || [];
    expect(bridgeRules.length, '未匹配到 .k-bridge-dialog 规则块').toBeGreaterThanOrEqual(5);
    const sliced = bridgeRules.join('\n');
    expect(sliced).not.toMatch(/#[0-9a-fA-F]{3,6}/);
    // 明暗主题靠 --coss-* 令牌自动切换，slice 内必须走变量。
    expect(sliced).toContain('var(--coss-text)');
    expect(sliced).toContain('var(--coss-border-strong)');
  });

  it('UI-MODAL-07: 宿主 iframe sandbox 未放宽（禁止用 allow-modals 兜底）', () => {
    const app = read(APP_TSX);
    expect(app).toContain('sandbox="allow-scripts allow-forms allow-downloads"');
    expect(app).not.toContain('allow-modals');
  });

  it('UI-MODAL-08: KenshioBridge.navigate 只发送白名单 payload，宿主严格校源+白名单', () => {
    const posted: Array<Record<string, any>> = [];
    const parent = { postMessage: (msg: Record<string, any>) => posted.push(msg) };
    const sandbox: Record<string, any> = {
      console,
      Map,
      Set,
      Promise,
      Date,
      URLSearchParams,
      document: {
        documentElement: { dataset: { bridgeNonce: 'nonce-1', theme: 'light' }, classList: { toggle: () => undefined } },
      },
      window: { parent, addEventListener: () => undefined },
    };
    vm.createContext(sandbox);
    vm.runInContext(EXT_BRIDGE_SCRIPT, sandbox);
    const bridge = sandbox.window.KenshioBridge;
    expect(typeof bridge.navigate).toBe('function');

    expect(bridge.navigate({ tab: 'cognitive', lens: 'space', scopeKey: 'web:group:100', atomId: 'claim-1' })).toBe(true);
    expect(posted.at(-1)).toMatchObject({
      __kenshioBridge: true,
      type: 'kenshio:navigate',
      nonce: 'nonce-1',
      payload: { tab: 'cognitive', lens: 'space', scopeKey: 'web:group:100', atomId: 'claim-1' },
    });

    // 非法 tab/lens/scopeKey/atomId 在扩展页侧先过滤，绝不透传给宿主。
    expect(bridge.navigate({ tab: 'system' })).toBe(false);
    expect(bridge.navigate({ tab: 'media', lens: 'evil', scopeKey: 'javascript:alert(1)', atomId: '../../etc/passwd' })).toBe(true);
    expect(posted.at(-1)?.payload).toEqual({ tab: 'media' });

    // 无 nonce（iframe 自导航到外部页）时 fail-closed。
    const detached: Array<Record<string, any>> = [];
    const detachedSandbox: Record<string, any> = {
      console, Map, Set, Promise, Date, URLSearchParams,
      document: { documentElement: { dataset: {}, classList: { toggle: () => undefined } } },
      window: { parent: { postMessage: (msg: Record<string, any>) => detached.push(msg) }, addEventListener: () => undefined },
    };
    vm.createContext(detachedSandbox);
    vm.runInContext(EXT_BRIDGE_SCRIPT, detachedSandbox);
    expect(detachedSandbox.window.KenshioBridge.navigate({ tab: 'cognitive' })).toBe(false);
    expect(detached).toHaveLength(0);

    // 宿主侧：只接受同源 iframe + nonce，并对 tab/lens/scopeKey/atomId 做白名单校验。
    const app = read(APP_TSX);
    expect(app).toContain("msg.type === 'kenshio:navigate'");
    expect(app).toContain('ev.source !== frame.contentWindow');
    expect(app).toContain('NAV_TABS');
    expect(app).toContain('NAV_LENSES');
    expect(app).toContain('NAV_SCOPE_RE');
    expect(app).toContain('NAV_ATOM_RE');
    expect(app).toContain('setCognitiveTarget');
    expect(app).toContain('setMediaTarget');

  });
});
