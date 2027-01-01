import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { configActivationFailure } from '../web/src/lib/utils.ts';
import { wakePrefixExamples } from '../web/src/lib/wake-prefix.ts';

/**
 * 主控制台文案门禁（web/src/**）。
 *
 * `tests/ui-copy.test.ts` 只扫扩展示例页；主控制台（React 源码里的 JSX 文案、
 * toast、页面标题）此前完全不在门禁内，导致 KV-Cache / SQLite / Exit 43 / L3 Quirks
 * 这类内部术语和「失败就完事」的错误 toast 一路进到用户眼前。这里补上主控制台的规则：
 *
 * 1. 用户可见文案禁止内部术语（词表见 JARGON_TERMS）；技术标识 / 模型 ID 等确需原样展示的，
 *    用 ALLOWLIST 逐条豁免并写明理由，不允许空 allowlist 或宽泛正则放行。
 * 2. 每个错误 toast 必须给出下一步（刷新/重试/检查/稍后/前往…），原始 err.message 不得
 *    直接当主文案（只作 `errorCopy` 的次要说明）。
 * 3. 页面 title / subtitle 保持一句话：title ≤ 20 字、subtitle ≤ 48 字，且不出现句号收尾。
 *
 * 只做静态扫描：忽略注释；字符串只扫含中文的（纯英文标识符/配置键天然排除），
 * JSX 文本节点则全扫（这样 `Max Tokens` 这类纯英文标签也能被抓住）。
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONSOLE_SRC = path.join(REPO_ROOT, 'web', 'src');

/**
 * 模型/配置页共用的纯函数（`web/src/views/models/format.ts`）行为断言。
 *
 * 为什么用运行时 require 而不是静态 import：根 tsconfig 是 NodeNext、web/tsconfig.json 是
 * Bundler，静态引入 web 源文件会因其中的无扩展名相对导入触发 TS2835；这里只加载纯
 * TypeScript 模块做行为断言，不参与根程序类型检查。Node 22 的类型剥离支持直接 require .ts。
 */
interface ModelsFormatHelpers {
  SECRET_PLACEHOLDER: string;
  backendErrorCopy: (what: string, next: string, err?: unknown) => string;
  backendErrorDetail: (err?: unknown, maxLength?: number) => string;
  headersToText: (headers?: Record<string, string>) => string;
  isEmbeddingProvider: (provider?: {
    effectiveCapabilities?: { embedding?: boolean };
    capabilities?: { embedding?: boolean };
  }) => boolean;
  isSensitiveHeaderName: (name: string) => boolean;
  mergeOverrideChanges: (
    latest: Record<string, Record<string, unknown>> | undefined,
    changes: Record<string, Record<string, unknown> | null>,
    base?: Record<string, Record<string, unknown>>,
  ) => { next: Record<string, Record<string, unknown>>; conflicts: string[] };
  overridesEqual: (left?: Record<string, unknown>, right?: Record<string, unknown>) => boolean;
  parseHeaders: (text: string) => { headers?: Record<string, string>; error?: string };
}

const modelsFormat = createRequire(import.meta.url)(
  path.join(CONSOLE_SRC, 'views', 'models', 'format.ts'),
) as ModelsFormatHelpers;

function listTsxFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listTsxFiles(abs));
    else if (entry.isFile() && entry.name.endsWith('.tsx')) out.push(abs);
  }
  return out.sort();
}

/** 读取 web/src 下的任意源码（.ts 与 .tsx），供实现约束的静态检查使用。 */
function readWebSource(rel: string): string {
  return fs.readFileSync(path.join(CONSOLE_SRC, rel), 'utf8');
}

const TSX_FILES = listTsxFiles(CONSOLE_SRC).map((file) => ({
  file,
  rel: path.relative(CONSOLE_SRC, file).split(path.sep).join('/'),
  src: fs.readFileSync(file, 'utf8'),
}));

/** 去掉注释：注释里出现内部术语不算用户可见文案。 */
function stripComments(src: string): string {
  return src
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/^\s*\/\/.*$/gm, ' ');
}

/** 模板字符串里的运行时插值不是文案，替换成占位符再检查。 */
function normalizeTemplate(raw: string): string {
  return raw
    .replace(/\$\{[\s\S]*?\}/g, 'X')
    .replace(/\\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

interface CopyHit {
  line: number;
  text: string;
}

/** 抽出「用户可能看到的文案」：含中文的字符串字面量 + 所有 JSX 文本节点。 */
function visibleCopy(src: string): CopyHit[] {
  const code = stripComments(src);
  const lineAt = (index: number) => code.slice(0, index).split('\n').length;
  const hits: CopyHit[] = [];

  const quoted = [/`((?:\\.|[^`\\])*)`/g, /'((?:\\.|[^'\\\n])*)'/g, /"((?:\\.|[^"\\\n])*)"/g];
  for (const re of quoted) {
    for (const match of code.matchAll(re)) {
      const raw = match[1] ?? '';
      // 纯英文标识符（配置键、模型 ID、插件名）不是界面文案；含中文的才按文案检查。
      if (!/[\u4e00-\u9fff]/.test(raw)) continue;
      const text = normalizeTemplate(raw);
      if (text) hits.push({ line: lineAt(match.index ?? 0), text });
    }
  }

  for (const match of code.matchAll(/>([^<>{}]+)</g)) {
    const text = (match[1] ?? '').replace(/\s+/g, ' ').trim();
    if (!text || /=>|&&|\|\|/.test(text)) continue;
    if (!/[A-Za-z\u4e00-\u9fff]/.test(text)) continue;
    hits.push({ line: lineAt(match.index ?? 0), text });
  }

  return hits;
}

/** 内部术语黑名单：用户不该在界面上看到实现细节与代号。 */
const JARGON_TERMS = [
  'KV-Cache',
  'SQLite',
  'Quirk',
  'Exit 43',
  '0-Token',
  'S1',
  'S4',
  'L1',
  'L2',
  'L3',
  'Embedding',
  'LLM',
  'maxTokens',
  'Max Tokens',
  'ONNX',
  'bge-m3',
  'FTS5',
  'RRF',
  'RAG',
  'vec_status',
  'scope_key',
  'RFC 6238',
  'TOTP',
  'persona_id',
  'Iris',
  // 模型用量单位写作 token。登录、访问等凭据仍应明确称为令牌。
  '词元',
  'Access Token',
  'Refresh Token',
  'Bearer Token',
  '登录 token',
  '认证 token',
] as const;

/** 术语匹配：按标识符边界匹配，避免把 `endpoint-embeddinggemma` 这类模型 ID 误判。 */
function jargonMatcher(term: string): RegExp {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`, 'i');
}

/**
 * 导出给测试失败信息用：把 allowlist 的「文件 + 命中文案片段」组合列出来。
 *
 * 历史遗留只允许通过这里显式豁免，不允许把规则改宽。每条都必须写明为什么用户不能看到
 * 人话版本；新增豁免前先问：这条真的没法改写吗？
 */
interface CopyAllowEntry {
  rule: 'jargon' | 'toast';
  file: string;
  match: string;
  reason: string;
}

const ALLOWLIST: CopyAllowEntry[] = [
  {
    rule: 'jargon',
    file: 'views/models/EmbeddingEnginePanel.tsx',
    match: '例如 ollama/embeddinggemma 或 llamacpp/embeddinggemma',
    reason: '模型 ID 示例：用户要原样填进端点配置，改写会选错模型',
  },
  {
    rule: 'jargon',
    file: 'views/models/EmbeddingEnginePanel.tsx',
    match: '选择视觉向量模型，如 gemini/multimodalembedding',
    reason: '同上，多模态向量模型 ID 必须保持官方名称',
  },
  {
    rule: 'jargon',
    file: 'views/models/EmbeddingEnginePanel.tsx',
    match: '内置 bge-m3',
    reason: '同上：向量预设卡片的标题必须写明内置模型名，否则用户无法与提供商里的同名模型对照',
  },
  {
    rule: 'jargon',
    file: 'views/models/ModelsPage.tsx',
    match: '文本向量与视觉向量：内置 bge-m3、自定义端点与 EmbeddingGemma 2 图文同空间一键对齐',
    reason: '二级 Tab 的页面说明需要点明内置模型名，保持与向量引擎页文案一致',
  },
];

function isAllowed(rule: CopyAllowEntry['rule'], rel: string, text: string): boolean {
  return ALLOWLIST.some(
    (entry) => entry.rule === rule && entry.file === rel && text.includes(entry.match),
  );
}

/** 错误 toast 的「下一步」动作词。 */
const NEXT_STEP_WORDS =
  /刷新|重试|再试|重新|检查|稍后|前往|去「|设置|登录|修改|修正|填写|选择|开启|启用|关闭|确认|重启|更新|查看|等待|联系|保存|删除|上传|下载|切换|调整|补充|输入|重载|重开/;

interface ToastCall {
  line: number;
  text: string;
}

/** 朴素括号配平扫描出每个 showToast(...) 调用的完整源码片段。 */
function findToastCalls(src: string): ToastCall[] {
  const code = stripComments(src);
  const calls: ToastCall[] = [];
  for (const match of code.matchAll(/showToast\(/g)) {
    const start = match.index ?? 0;
    let i = start + 'showToast('.length;
    let depth = 1;
    while (i < code.length && depth > 0) {
      const ch = code[i];
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
      i += 1;
    }
    calls.push({
      line: code.slice(0, start).split('\n').length,
      text: code.slice(start, i),
    });
  }
  return calls;
}

/** 错误 toast 主文案里直接拼原始异常对象的模式（原始 message 只能作次要说明）。 */
const RAW_MESSAGE_PRIMARY =
  /\b(e|err|error|apiErr|ex|exception)\s*\??\.\s*message\b|instanceof\s+Error\s*\?\s*\w+\.message/;

/** 取 showToast 的第一个实参文本（跳过嵌套括号/模板字符串里的逗号）。 */
function firstArgument(callText: string): string {
  const start = callText.indexOf('(') + 1;
  let depth = 0;
  let inTemplate = false;
  let quote = '';
  for (let i = start; i < callText.length; i += 1) {
    const ch = callText[i]!;
    if (inTemplate) {
      if (ch === '\\') i += 1;
      else if (ch === '`') inTemplate = false;
      continue;
    }
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '`') inTemplate = true;
    else if (ch === "'" || ch === '"') quote = ch;
    else if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    else if (ch === ',' && depth === 0) return callText.slice(start, i);
  }
  return callText.slice(start);
}

describe('主控制台文案：人能看懂、出错有下一步', () => {
  it('uses lowercase token for model usage, not credential labels or implementation names', () => {
    const forbidden = (text: string) => JARGON_TERMS.some(term => jargonMatcher(term).test(text));
    expect(forbidden('估算 120 token · 元 / 百万 token')).toBe(false);
    for (const text of ['登录 token', '输入 Access Token', '内部 maxTokens', '0-Token', '估算词元']) {
      expect(forbidden(text), text).toBe(true);
    }
  });

  it('keeps internal jargon out of user-visible copy', () => {
    const offenders: string[] = [];
    for (const { rel, src } of TSX_FILES) {
      for (const hit of visibleCopy(src)) {
        for (const term of JARGON_TERMS) {
          if (!jargonMatcher(term).test(hit.text)) continue;
          if (isAllowed('jargon', rel, hit.text)) continue;
          offenders.push(`${rel}:${hit.line}: 出现内部术语「${term}」→ ${hit.text.slice(0, 80)}`);
        }
      }
    }
    expect(offenders, `用户可见文案里出现内部术语：\n${offenders.join('\n')}`).toEqual([]);
  });

  it('every error toast tells the user what to do next', () => {
    const offenders: string[] = [];
    for (const { rel, src } of TSX_FILES) {
      for (const call of findToastCalls(src)) {
        if (!/['"]error['"]/.test(call.text)) continue;
        if (isAllowed('toast', rel, call.text)) continue;
        if (firstArgument(call.text).trim().startsWith('configActivationFailure(')) continue;
        if (!NEXT_STEP_WORDS.test(call.text)) {
          offenders.push(`${rel}:${call.line}: ${call.text.replace(/\s+/g, ' ').slice(0, 120)}`);
        }
      }
    }
    expect(offenders, `错误 toast 缺少「下一步怎么办」：\n${offenders.join('\n')}`).toEqual([]);
    expect(configActivationFailure({ restored: true })).toMatch(NEXT_STEP_WORDS);
    expect(configActivationFailure({ restored: false })).toMatch(NEXT_STEP_WORDS);
  });

  it('keeps raw error.message as secondary detail, not the primary toast copy', () => {
    const offenders: string[] = [];
    for (const { rel, src } of TSX_FILES) {
      for (const call of findToastCalls(src)) {
        if (!/['"]error['"]/.test(call.text)) continue;
        if (isAllowed('toast', rel, call.text)) continue;
        const primary = firstArgument(call.text);
        if (RAW_MESSAGE_PRIMARY.test(primary)) {
          offenders.push(`${rel}:${call.line}: ${primary.replace(/\s+/g, ' ').slice(0, 120)}`);
        }
      }
    }
    expect(
      offenders,
      `错误 toast 把原始 err.message 当主文案了（请用 errorCopy 放成次要说明）：\n${offenders.join('\n')}`,
    ).toEqual([]);
  });

  it('keeps page titles and subtitles to one short sentence', () => {
    const TITLE_LIMIT = 20;
    const SUBTITLE_LIMIT = 48;
    const offenders: string[] = [];
    const pattern = /\b(title|subtitle)\s*:\s*(['"`])((?:\\.|(?!\2)[^\\\n])*)\2/g;
    for (const { rel, src } of TSX_FILES) {
      const code = stripComments(src);
      for (const match of code.matchAll(pattern)) {
        const key = match[1] as 'title' | 'subtitle';
        const text = normalizeTemplate(match[3] ?? '');
        const limit = key === 'title' ? TITLE_LIMIT : SUBTITLE_LIMIT;
        const line = code.slice(0, match.index ?? 0).split('\n').length;
        if (Array.from(text).length > limit) {
          offenders.push(`${rel}:${line}: ${key} 超过 ${limit} 字 → ${text}`);
        }
        if (text.includes('。')) {
          offenders.push(`${rel}:${line}: ${key} 应是名词短语，不要用句号收尾 → ${text}`);
        }
      }
    }
    expect(offenders, `页面标题/说明太长或不是一句话：\n${offenders.join('\n')}`).toEqual([]);
  });

  it('keeps the allowlist honest (entries still match real copy, reasons non-empty)', () => {
    const stale: string[] = [];
    for (const entry of ALLOWLIST) {
      const target = TSX_FILES.find((item) => item.rel === entry.file);
      if (!target) {
        stale.push(`allowlist 指向不存在的文件：${entry.file}`);
        continue;
      }
      if (!entry.reason.trim()) stale.push(`allowlist 缺少理由：${entry.file} / ${entry.match}`);
      if (entry.rule === 'jargon') {
        const hit = visibleCopy(target.src).some((copy) => copy.text.includes(entry.match));
        if (!hit) stale.push(`allowlist 的术语豁免已失效：${entry.file} / ${entry.match}`);
      } else {
        const hit = findToastCalls(target.src).some((call) => call.text.includes(entry.match));
        if (!hit) stale.push(`allowlist 的 toast 豁免已失效：${entry.file} / ${entry.match}`);
      }
    }
    expect(stale, `allowlist 需要清理：\n${stale.join('\n')}`).toEqual([]);
  });
});

/**
 * 审计修复 B（提供商/配置一致性）同一批门禁：
 * - 后端失败原因必须带 status / error code，不能只剩一句「失败了」；
 * - 已保存密钥与敏感请求头只以哨兵形式出现在编辑界面；
 * - 覆盖层保存走「只提交本会话修改 uid」的增量合并，不整表覆盖并发改动；
 * - 手动模型删除不再二次确认；模型页页签切走不丢草稿；配置中心插件参数保存后刷新插件。
 */
describe('提供商与配置中心：错误原因、密钥哨兵与并发一致性', () => {
  it('keeps backend status / error code in the user-facing error copy', () => {
    const backendError = Object.assign(
      new Error('Model "openai/gpt-4o" is auto-discovered; edit its capabilities through overrides instead'),
      {
        status: 409,
        data: {
          error: 'Model "openai/gpt-4o" is auto-discovered; edit its capabilities through overrides instead',
          details: { code: 'ERR_AUTO_MODEL' },
        },
      },
    );
    const copy = modelsFormat.backendErrorCopy('保存模型能力失败', '请检查模型标识与参数后重试', backendError);
    expect(copy).toContain('HTTP 409');
    expect(copy).toContain('ERR_AUTO_MODEL');
    expect(copy).toContain('auto-discovered');
    expect(copy).toContain('请检查模型标识与参数后重试');

    // 短中文原因直接作为可读详情；没有详情时不留下空括号。
    expect(modelsFormat.backendErrorDetail(new Error('提供商 ID 已存在'))).toBe('提供商 ID 已存在');
    expect(modelsFormat.backendErrorCopy('保存失败', '请重试')).toBe('保存失败，请重试');
    expect(modelsFormat.backendErrorCopy('保存失败', '请重试')).not.toContain('（）');
    // 非 JSON 响应时 api() 会拼 "HTTP 502"，详情里不能重复出现两次。
    expect(modelsFormat.backendErrorDetail(Object.assign(new Error('HTTP 502'), { status: 502 }))).toBe('HTTP 502');
  });

  it('shows only the sentinel for saved API keys / sensitive headers', () => {
    expect(modelsFormat.isSensitiveHeaderName('Authorization')).toBe(true);
    expect(modelsFormat.isSensitiveHeaderName('x-api-key')).toBe(true);
    expect(modelsFormat.isSensitiveHeaderName('X-Refresh-Token')).toBe(true);
    expect(modelsFormat.isSensitiveHeaderName('X-Secret-Signature')).toBe(true);
    expect(modelsFormat.isSensitiveHeaderName('X-Trace-Id')).toBe(false);

    const text = modelsFormat.headersToText({
      Authorization: 'Bearer sk-live-should-never-render',
      'X-Refresh-Token': 'rt-live-should-never-render',
      'X-Trace-Id': 'trace-1',
    });
    expect(text).toContain(modelsFormat.SECRET_PLACEHOLDER);
    expect(text).not.toContain('sk-live-should-never-render');
    expect(text).not.toContain('rt-live-should-never-render');
    expect(text).toContain('trace-1');

    // 未改动时原样回传哨兵（后端按「保留旧值」处理），不会把明文或空值写回去。
    const parsed = modelsFormat.parseHeaders(text);
    expect(parsed.headers?.['Authorization']).toBe(modelsFormat.SECRET_PLACEHOLDER);
    expect(parsed.headers?.['X-Trace-Id']).toBe('trace-1');
  });

  it('merges only this session UIDs into the latest overrides snapshot', () => {
    const base = { 'a/one': { capabilities: { vision: false } } };
    const latest = {
      'a/one': { capabilities: { vision: true } },
      'b/two': { quirks: { dropTemperature: true } },
    };

    // 只改 a/one：b/two 是其他页面并发写入的，必须原样保留。
    const plan = modelsFormat.mergeOverrideChanges(latest, { 'a/one': { capabilities: { vision: false } } }, base);
    expect(plan.next['b/two']).toEqual(latest['b/two']);
    expect(plan.next['a/one']).toEqual({ capabilities: { vision: false } });
    expect(plan.conflicts).toEqual(['a/one']);

    // 未和磁盘值冲突时不提示。
    const clean = modelsFormat.mergeOverrideChanges(latest, { 'c/three': { enabled: false } }, base);
    expect(clean.conflicts).toEqual([]);
    expect(clean.next['a/one']).toEqual(latest['a/one']);

    // null = 显式删除该 uid 的覆盖。
    const removed = modelsFormat.mergeOverrideChanges(latest, { 'b/two': null }, latest);
    expect('b/two' in removed.next).toBe(false);

    expect(modelsFormat.overridesEqual({ capabilities: { vision: false } }, { capabilities: { vision: false } })).toBe(true);
    expect(modelsFormat.overridesEqual({ enabled: true }, undefined)).toBe(true);
    expect(modelsFormat.overridesEqual({ enabled: false }, undefined)).toBe(false);
  });

  it('disables single-model test for embedding models with an explanation', () => {
    expect(modelsFormat.isEmbeddingProvider({ effectiveCapabilities: { embedding: true } })).toBe(true);
    expect(modelsFormat.isEmbeddingProvider({ effectiveCapabilities: { embedding: false } })).toBe(false);

    const expectations = [
      { rel: 'views/models/ProviderModelsPanel.tsx', disabled: 'disabled={embedding}' },
      { rel: 'views/models/ModelCatalogPanel.tsx', disabled: 'disabled={embedding}' },
    ];
    for (const { rel, disabled } of expectations) {
      const source = TSX_FILES.find((item) => item.rel === rel);
      expect(source, `缺少文件：${rel}`).toBeDefined();
      expect(source!.src, `${rel} 应对向量模型禁用单模型测试`).toMatch(/isEmbeddingProvider\(provider\)/);
      expect(source!.src, `${rel} 应说明向量模型不支持单模型测试`).toContain('向量模型不支持单模型测试');
      expect(source!.src, `${rel} 应禁用测试按钮`).toContain(disabled);
    }
  });

  it('deletes manual models without a second confirmation dialog', () => {
    const panel = TSX_FILES.find((item) => item.rel === 'views/models/ProviderModelsPanel.tsx');
    expect(panel).toBeDefined();
    expect(panel!.src).not.toContain('确认删除');
    expect(panel!.src).not.toMatch(/window\.confirm/);
    expect(panel!.src).toContain('onClick={() => onDelete(provider)}');
  });

  it('keeps model page single-level tabs and reloads plugins after config-center saves', () => {
    const page = TSX_FILES.find((item) => item.rel === 'views/models/ModelsPage.tsx');
    const tabs = TSX_FILES.find((item) => item.rel === 'components/ui/primitives.tsx');
    const app = TSX_FILES.find((item) => item.rel === 'App.tsx');
    expect(page).toBeDefined();
    expect(tabs).toBeDefined();
    expect(app).toBeDefined();

    // 模型页只保留外壳的一层 7+1 二级 Tab：页面内部再渲染 TabsList 会叠成两层 Tab，
    // 且「任务路由 / 向量引擎」容易指向同一份内容（2026-12 实机反馈）。
    const pageCode = stripComments(page!.src);
    expect(pageCode).not.toMatch(/\bTabsList\b/);
    expect(pageCode).not.toMatch(/\bTabsTrigger\b/);
    expect(pageCode).not.toMatch(/\bTabsContent\b/);
    // 四个二级 Tab 必须各自渲染独立面板，不允许把 embedding 映射回 routing。
    for (const panel of ['ProviderSourcesPanel', 'TaskRoutingPanel', 'EmbeddingEnginePanel', 'ModelCatalogPanel']) {
      expect(page!.src).toContain(panel);
    }
    expect(app!.src).toContain("subTab === 'routing' || subTab === 'embedding' || subTab === 'catalog'");
    expect(app!.src).not.toContain("subTab === 'routing' || subTab === 'embedding' ? 'routing'");
    // 向量配置（文本/视觉）只能出现在向量引擎面板里，避免与任务路由重复。
    const routing = TSX_FILES.find((item) => item.rel === 'views/models/TaskRoutingPanel.tsx');
    expect(routing).toBeDefined();
    expect(routing!.src).not.toContain('文本向量配置');
    expect(routing!.src).not.toContain('视觉向量配置');
    const embedPanel = TSX_FILES.find((item) => item.rel === 'views/models/EmbeddingEnginePanel.tsx');
    expect(embedPanel).toBeDefined();
    expect(embedPanel!.src).toContain('文本向量配置');
    expect(embedPanel!.src).toContain('视觉向量配置');
    // Tabs 原语的 keepMounted 能力保留给其它页面使用。
    expect(tabs!.src).toContain('keepMounted={keepMounted}');

    // 结构化插件保存与系统设置分别刷新，不再分派整份配置文件名。
    expect(app!.src).toContain('onReloadPlugins={refreshPluginManager}');
    expect(app!.src).toContain('onConfigSaved={loadSystem}');
    expect(app!.src).not.toContain('plugin-configs.json');
  });

  it('keeps the visual editor validation and reports activation separately from save failure', () => {
    const view = readWebSource('views/ConfigCenterView.tsx');
    expect(view).toContain('validatePluginConfigDraft(plugin.schema, cfg)');
    expect(view).toContain('if (res.activationFailed) throw new Error(configActivationFailure(res))');
    expect(view).toContain("errorCopy('保存配置失败'");
    expect(view).toContain('await onReloadPlugins()');
    expect(view).toContain('配置已保存，但控制台刷新失败');
    expect(view).toContain('const dirtyIds = dirtyModuleIds(dirtyMap)');
    expect(view).toContain('save(dirtyIds, true)');
    expect(view).not.toContain('dirtyVisibleIds');
    expect(view).toContain('if (invalidJson[id]) throw');
    expect(view).toContain('if (saveLock.current || !ids.length) return');
    expect(view).toContain('disabled={anyDirty} onClick={() => void onRestart()}');
  });

  it('never prefills the saved API key into editable draft state', () => {
    const editor = readWebSource('views/models/useModelsEditor.ts');
    // 草稿里的 apiKey 永远从空串开始；只允许通过布尔标记提示「已保存密钥」。
    expect(editor).toMatch(/apiKey: ''/);
    expect(editor).not.toMatch(/apiKey:\s*source\.apiKey/);
    expect(editor).toContain('keyAlreadySet: Boolean(source.apiKey)');
    // 请求头未改动时整份省略（不拿旧快照整份覆盖），只有改过才回传。
    expect(editor).toContain('headersChanged');
    expect(editor).toContain('headersToText(originHeaders)');
  });

  it('keeps per-plugin structured forms and removes general file editing from the console', () => {
    const config = readWebSource('views/ConfigCenterView.tsx');
    const plugins = readWebSource('views/PluginsView.tsx');
    expect(plugins).toContain('export function PluginSchemaFields');
    expect(plugins).toContain('已改动 {changedKeys.length} 项');
    expect(plugins).toContain('<PluginSchemaFields');
    expect(plugins).toContain('configHidden');
    expect(plugins).toContain('configLoadError');
    expect(plugins).toContain('validatePluginConfigDraft');
    expect(plugins).toContain('savePluginConfig');
    expect(plugins).toContain('await onReload()');
    expect(plugins).not.toContain('/api/plugins/gate-check');
    expect(plugins).not.toContain('/api/updates/plugins');
    expect(config).toContain('<SchemaForm');
    expect(config).toContain('data-config-dirty');
    expect(config).not.toMatch(/ConfigsAndLogsView|JSON 源码|源码配置|raw-json/);
    expect(readWebSource('views/LogsView.tsx')).not.toContain('/api/configs');
    const cards = readWebSource('views/plugin-packages/PackageList.tsx');
    expect(cards).toContain("status === 'failed'");
    expect(cards).toContain('已停用');
    expect(cards).toContain('加载失败的插件');
  });

  it('groups pipeline schema fields and lets config-center search groups and restore drafts', () => {
    const schemaForm = fs.readFileSync(path.join(CONSOLE_SRC, 'components', 'ui', 'schema-form.tsx'), 'utf8');
    const configCenter = fs.readFileSync(path.join(CONSOLE_SRC, 'views', 'ConfigCenterView.tsx'), 'utf8');

    expect(schemaForm).toContain("String(field.group ?? '')");
    expect(schemaForm).toContain('groupedEntries');
    expect(schemaForm).toContain("group || '__default'");
    expect(configCenter).toContain("String(field.group ?? '')");
    expect(configCenter).toContain('handleDiscardDirty');
    expect(configCenter).toContain('已还原未保存的修改');
  });

  it('shows the effective command and chat prefix examples from the current draft', () => {
    expect(wakePrefixExamples()).toEqual({
      commandPrefix: '/',
      chatPrefix: '/',
      groupWakePrefixRequired: false,
      privateWakePrefixRequired: false,
    });
    expect(wakePrefixExamples({ wakePrefixes: [' ! '], chatWakePrefix: ' ', privateWakePrefixRequired: true })).toEqual({
      commandPrefix: '!',
      chatPrefix: '!',
      groupWakePrefixRequired: false,
      privateWakePrefixRequired: true,
    });
    expect(wakePrefixExamples({ wakePrefixes: [' ', '!', ' !! '], chatWakePrefix: ' chat ' })).toEqual({
      commandPrefix: '!!',
      chatPrefix: '!!chat',
      groupWakePrefixRequired: true,
      privateWakePrefixRequired: false,
    });
    expect(wakePrefixExamples({ wakePrefixes: [], chatWakePrefix: 'chat', privateWakePrefixRequired: true })).toEqual({
      commandPrefix: '/',
      chatPrefix: '/chat',
      groupWakePrefixRequired: true,
      privateWakePrefixRequired: true,
    });
  });

  it('saves overrides incrementally instead of replacing the whole table', () => {
    const api = readWebSource('views/models/api.ts');
    expect(api).toContain('mergeOverrideChanges');
    expect(api).toContain("api<{ overrides: Record<string, ModelOverrideEntry> }>('GET', '/api/models')");
    expect(api).toContain('changes: Record<string, ModelOverrideEntry | null>');

    const catalog = TSX_FILES.find((item) => item.rel === 'views/models/ModelCatalogPanel.tsx');
    expect(catalog).toBeDefined();
    expect(catalog!.src).toContain('dirtyUidsRef');
    // 冲突/刷新提示必须可见，不能只在 console 里。
    expect(catalog!.src).toContain('conflictUids');
    expect(catalog!.src).toContain('请刷新后复查');
    expect(catalog!.src).not.toContain('saveOverrides(cleanOverridesForSave(overridesDraft))');
  });
});
