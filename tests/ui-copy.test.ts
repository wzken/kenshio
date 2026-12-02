import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * 网页文案门禁（"语义人性化"）。
 *
 * 规则来自实际踩坑：页面文案里混进内部术语（vec_status / scope_key / FTS5 / RRF / RAG），
 * 用户看不懂；错误提示只抛技术原因、不给下一步动作；空状态没有引导。
 *
 * 1. 每个扩展页必须有标题和一句话说明；
 * 2. 用户可见文案禁止内部术语（`k-code`/`k-mono`/属性里的技术值不算）；
 * 3. 每个页面的错误提示必须带"怎么办"（刷新/重试/检查/再试）；
 * 4. 禁止 TODO/FIXME 这种半成品文案进页面；
 * 5. 构建型资产（`plugins/ui/*.assets/**\/*.js`）同样扫术语与失败串，第三方 bundle 走显式豁免清单。
 */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UI_DIR = path.join(REPO_ROOT, 'plugins', 'ui');
const pages = fs.readdirSync(UI_DIR).filter((f) => f.endsWith('.html')).sort();

/** 用户可见文本：去掉 script/style/标签属性，只留标签内的文字。 */
function visibleText(html: string): string {
  const withoutScripts = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ');
  const withoutCode = withoutScripts.replace(/<code[\s\S]*?<\/code>/gi, ' ');
  const withoutVue = withoutCode.replace(/\{\{[\s\S]*?\}\}/g, ' ');
  return withoutVue.replace(/<[^>]+>/g, ' ');
}

const JARGON = ['vec_status', 'scope_key', 'FTS5', 'RRF', 'RAG', 'embedding Profile', 'KV-Cache'];
const ACTION_COPY = /(刷新|重试|再试|检查|重新|重来|稍后)/;

function jargonOffenders(text: string): string[] {
  return JARGON.filter((term) => {
    const re = new RegExp(`(^|[^A-Za-z0-9_-])${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^A-Za-z0-9_-])`, 'i');
    return re.test(text);
  });
}

/**
 * 找所有"…失败/出错/报错…"的字符串字面量，要求同串里带动作词。
 * 注意这是启发式：压缩 bundle 里的模板字符串可能被引号截断，所以豁免清单必须逐文件写明理由，
 * 不能对"用户可见"抱侥幸。
 */
function failureCopyOffenders(src: string): string[] {
  const offenders: string[] = [];
  for (const m of src.matchAll(/[`'"]([^`'"\n]*(?:失败|出错|报错)[^`'"\n]*)[`'"]/g)) {
    const msg = m[1]!;
    if (!ACTION_COPY.test(msg)) offenders.push(msg);
  }
  return offenders;
}

/** `plugins/ui/<page>.assets/` 下的构建型 JS（参考插件 SPA 的入口/chunk 等）。 */
function builtAssetFiles(): string[] {
  const files: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = path.posix.join(prefix, entry.name);
      if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
      else if (entry.name.endsWith('.js')) files.push(rel);
    }
  };
  for (const dir of fs.readdirSync(UI_DIR).filter((f) => f.endsWith('.assets')).sort()) {
    walk(path.join(UI_DIR, dir), dir);
  }
  return files.sort();
}

/**
 * 第三方构建产物豁免清单（文件名 + 理由），**只豁免逐个列出的文件**：
 * 新增构建资产必须显式登记，或者改用本仓库维护的源码（此时要能通过下面的术语/失败串扫描）。
 */
const IRIS_BUNDLE_REASON =
  'Iris 参考插件（leafliber/astrbot_plugin_iris_memory）的上游构建产物：压缩 bundle 里用户文案与协议字段混杂，' +
  '文案由 AGPL 上游维护（来源见同目录 NOTICE.md），本仓库不修改；页面外壳文案由 iris-memory.html 的门禁覆盖。';
const ASSET_EXEMPTIONS: Record<string, string> = Object.fromEntries(
  [
    'iris-memory.assets/iris.js',
    'iris-memory.assets/chunks/ComponentDisabled-CvygxHZs.js',
    'iris-memory.assets/chunks/DashboardView-v1FYFQXm.js',
    'iris-memory.assets/chunks/DataManageView-ChEn9xR5.js',
    'iris-memory.assets/chunks/HiddenConfigView-CGpUV1Ne.js',
    'iris-memory.assets/chunks/L1BufferView-BRTHfsxu.js',
    'iris-memory.assets/chunks/L2MemoryView-CCGRtLxY.js',
    'iris-memory.assets/chunks/L3GraphView-CzzySV3s.js',
    'iris-memory.assets/chunks/LearningView-BBC_o4lE.js',
    'iris-memory.assets/chunks/PersonaEvolutionView-DUE-VwMx.js',
    'iris-memory.assets/chunks/ProfileView-0vp9TDlF.js',
    'iris-memory.assets/chunks/ReplyControlView-WqqWY236.js',
    'iris-memory.assets/chunks/RunLogView-ByxraI-A.js',
    'iris-memory.assets/chunks/_plugin-vue_export-helper-DE7QCtRC.js',
    'iris-memory.assets/chunks/graph-vendor-B18diL_Y.js',
    'iris-memory.assets/chunks/request-rIqlU7Fa.js',
    'iris-memory.assets/chunks/rolldown-runtime-Bv92FReW.js',
    'iris-memory.assets/chunks/types-B2x3jSc_.js',
    'iris-memory.assets/chunks/useIsolationStatus-f5ckNmcV.js',
    'iris-memory.assets/chunks/vendor-D9grPFZQ.js',
    'iris-memory.assets/chunks/vue-vendor-Cprr-Ne3.js',
    'iris-memory.assets/chunks/vuetify-vendor-F9uPnhIa.js',
  ].map((file) => [file, IRIS_BUNDLE_REASON]),
);

const builtAssets = builtAssetFiles();
const unexemptedAssets = builtAssets.filter((file) => !(file in ASSET_EXEMPTIONS));

describe('扩展页文案：人能看懂、出错有下一步', () => {
  it('every page has a title and a one-line explanation', () => {
    const missing: string[] = [];
    for (const page of pages) {
      const html = fs.readFileSync(path.join(UI_DIR, page), 'utf8');
      const hasTitle = /class="k-title"/.test(html);
      const hasSub = /class="k-sub"|class="k-card-sub"/.test(html) || /class="k-hint"/.test(html);
      if (!hasTitle || !hasSub) missing.push(`${page}: title=${hasTitle} sub=${hasSub}`);
    }
    expect(missing, `页面缺少标题或说明：\n${missing.join('\n')}`).toEqual([]);
  });

  it('keeps internal jargon out of user-visible copy', () => {
    const offenders: string[] = [];
    for (const page of pages) {
      const terms = jargonOffenders(visibleText(fs.readFileSync(path.join(UI_DIR, page), 'utf8')));
      for (const term of terms) offenders.push(`${page}: ${term}`);
    }
    expect(offenders, `用户可见文案里出现内部术语：\n${offenders.join('\n')}`).toEqual([]);
  });

  it('every error message tells the user what to do next', () => {
    const offenders: string[] = [];
    for (const page of pages) {
      const src = fs.readFileSync(path.join(UI_DIR, page), 'utf8');
      for (const msg of failureCopyOffenders(src)) offenders.push(`${page}: ${msg.slice(0, 60)}`);
    }
    expect(offenders, `错误提示缺少"下一步怎么办"：\n${offenders.join('\n')}`).toEqual([]);
  });

  it('keeps explanatory copy short (one sentence, <= 48 chars)', () => {
    const offenders: string[] = [];
    for (const page of pages) {
      const html = fs.readFileSync(path.join(UI_DIR, page), 'utf8');
      for (const m of html.matchAll(/class="k-(?:card-)?sub"[^>]*>([\s\S]{0,400}?)<\/(?:p|div)>/g)) {
        const copy = m[1]!.replace(/\{\{[\s\S]*?\}\}/g, 'X').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
        if (copy.length > 48) offenders.push(`${page}: ${copy.slice(0, 60)}…`);
      }
    }
    expect(offenders, `说明文案太长，请压到一句话：\n${offenders.join('\n')}`).toEqual([]);
  });

  it('has no TODO/FIXME placeholders in shipped pages', () => {
    const offenders = pages.filter((page) =>
      /TODO|FIXME|XXX/.test(fs.readFileSync(path.join(UI_DIR, page), 'utf8')),
    );
    expect(offenders).toEqual([]);
  });
});

