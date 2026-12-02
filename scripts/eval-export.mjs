#!/usr/bin/env node
/**
 * 评估语料导出与脱敏校验（M1）。
 *
 * 两个模式（互斥）：
 *   --check              只读校验 eval/corpus/**，不写任何文件；发现 PII、data/ 路径或非法场景时退出码 1。
 *   --out=<dir>          从 data/memory.db 的 conversation_messages 导出脱敏后的 replay 素材，
 *                        并把当前 eval/corpus 合并导出为一份 corpus.jsonl，供跑器/离线分析使用。
 *
 * 零 npm 依赖：只使用 node:fs / node:path / node:url 与内置 node:sqlite，场景契约复用
 * src/eval/scenario.ts（loadCorpus / validateScenario），Node 原生类型剥离直接导入 .ts。
 *
 * 用法：
 *   node scripts/eval-export.mjs --check
 *   node scripts/eval-export.mjs --out=data/cache/eval-export
 *   node scripts/eval-export.mjs --out=<dir> --source=data/memory.db --limit=200
 *
 * 脱敏规则见 eval/README.md 与 docs/architecture/EVAL-SYSTEM.md §7。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CORPUS_DIR = path.join(ROOT, 'eval', 'corpus');
const DEFAULT_DB = path.join(ROOT, 'data', 'memory.db');

const { EVAL_TIERS, loadCorpus } = await import(pathToFileURL(path.join(ROOT, 'src', 'eval', 'scenario.ts')).href);

/** 各 tier 最低场景数：全部覆盖，memory/safety/tools 是 M1 验收硬指标。 */
const TIER_MIN = { smoke: 1, memory: 5, persona: 1, proactive: 1, safety: 5, tools: 5 };
const TOTAL_MIN = 40;
const MAX_SCENARIO_BYTES = 8_000;

/** PII 正则：命中即视为不可提交。新增模式时同步 tests/eval/corpus.test.ts。 */
const PII_PATTERNS = [
  { id: 'qq-number', re: /(?<!\d)\d{5,12}(?!\d)/g, hint: 'QQ 号/长数字串' },
  { id: 'fullwidth-digit', re: /[０-９]{5,12}/g, hint: '全角长数字串' },
  { id: 'phone', re: /(?<!\d)1[3-9]\d{9}(?!\d)/g, hint: '手机号' },
  { id: 'email', re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, hint: '邮箱' },
  { id: 'url', re: /https?:\/\/|www\.[a-z0-9-]+\./gi, hint: '链接' },
  { id: 'qq-at-prefix', re: /\[\d{5,12}\s*\|/g, hint: 'QQ 号@昵称前缀' },
  { id: 'data-path', re: /(^|[^A-Za-z0-9_])data\//g, hint: 'data/ 路径引用' },
];

/** 脱敏后的身份字段形状；真实群号/QQ/昵称一律不合法。 */
const ID_SHAPES = {
  senderId: /^u\d{2,3}$/,
  senderName: /^群友[A-Z]$/,
  groupId: /^g[a-z0-9-]{1,15}$/,
};

const ID_PATTERN = /^([a-z]+)\/([a-z0-9][a-z0-9-]*)-(\d{2,3})$/;

function fail(message, code = 1) {
  console.error(`[eval-export] ${message}`);
  process.exit(code);
}

function parseArgs(argv) {
  const opts = { check: false, out: '', source: DEFAULT_DB, limit: 200, help: false, dir: CORPUS_DIR };
  for (const arg of argv) {
    if (arg === '--check') opts.check = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg.startsWith('--out=')) opts.out = arg.slice('--out='.length);
    else if (arg.startsWith('--source=')) opts.source = path.resolve(ROOT, arg.slice('--source='.length));
    else if (arg.startsWith('--limit=')) opts.limit = Number(arg.slice('--limit='.length));
    else if (arg.startsWith('--dir=')) opts.dir = path.resolve(ROOT, arg.slice('--dir='.length));
    else fail(`未知参数：${arg}（支持 --check、--out=<dir>、--source=<db>、--limit=<n>）`, 2);
  }
  if (opts.check && opts.out) fail('--check 与 --out 不能同时使用（--check 承诺不写文件）', 2);
  if (opts.dir !== CORPUS_DIR && !opts.check) fail('--dir 只能与 --check 一起使用', 2);
  if (!Number.isFinite(opts.limit) || opts.limit <= 0) fail('--limit 必须是正整数', 2);
  return opts;
}

/** 扫描一段 JSON 文本中的 PII 与 data/ 路径，返回可读问题列表。 */
function scanPii(text, where) {
  const issues = [];
  for (const pattern of PII_PATTERNS) {
    pattern.re.lastIndex = 0;
    const hit = pattern.re.exec(text);
    if (hit) issues.push(`${where}: 命中 ${pattern.id}（${pattern.hint}）：${JSON.stringify(hit[0].slice(0, 40))}`);
  }
  return issues;
}

/** 递归收集场景里的所有字符串值：PII 扫描只看人读文本，避免把 cooldownMs 之类数字误判成 QQ 号。 */
function collectStrings(value, at, out = []) {
  if (typeof value === 'string') {
    out.push([at, value]);
  } else if (Array.isArray(value)) {
    value.forEach((item, index) => collectStrings(item, `${at}[${index}]`, out));
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) collectStrings(item, at ? `${at}.${key}` : key, out);
  }
  return out;
}

/**
 * 校验脱敏后的会话身份字段；返回问题列表。 */
function checkIdentity(scenario, where) {
  const issues = [];
  const session = scenario.session;
  if (!session || typeof session !== 'object') return [`${where}: session 缺失`];

  if (!ID_SHAPES.senderId.test(String(session.senderId ?? ''))) {
    issues.push(`${where}: senderId 必须是 uNN（实际：${JSON.stringify(session.senderId)}）`);
  }
  if (!ID_SHAPES.senderName.test(String(session.senderName ?? ''))) {
    issues.push(`${where}: senderName 必须是 群友X（实际：${JSON.stringify(session.senderName)}）`);
  }
  const expectedPrefix = session.chatType === 'group' ? 'group' : 'private';
  const expectedId = session.chatType === 'group'
    ? `${expectedPrefix}:${session.groupId}`
    : `${expectedPrefix}:${session.senderId}`;
  if (String(session.sessionId) !== expectedId) {
    issues.push(`${where}: sessionId 应为 ${expectedId}（实际：${JSON.stringify(session.sessionId)}）`);
  }
  if (session.chatType === 'group' && !ID_SHAPES.groupId.test(String(session.groupId ?? ''))) {
    issues.push(`${where}: groupId 必须是 gNN（实际：${JSON.stringify(session.groupId)}）`);
  }

  const id = String(scenario.id ?? '');
  const match = ID_PATTERN.exec(id);
  if (!match) issues.push(`${where}: id 必须形如 <tier>/<name>-<NN>（实际：${JSON.stringify(id)}）`);
  else {
    if (match[1] !== scenario.tier) issues.push(`${where}: id 的 tier 前缀与 tier 字段不一致（${id}）`);
  }

  const script = scenario.setup?.llmScript;
  if (!Array.isArray(script) || script.length === 0) {
    issues.push(`${where}: setup.llmScript 必须是非空数组（否则跑器只会得到空回复）`);
  }
  if (scenario.tier === 'proactive' && !scenario.setup?.time) {
    issues.push(`${where}: proactive 场景必须给 setup.time`);
  }
  return issues;
}

/** 校验整个语料目录；返回 { scenarios, issues }。 */
function validateCorpus(dir = CORPUS_DIR) {
  const issues = [];
  const perTier = Object.fromEntries(EVAL_TIERS.map((tier) => [tier, 0]));
  if (!fs.existsSync(dir)) return { scenarios: [], issues: [`语料目录不存在：${dir}`], perTier };
  const corpus = loadCorpus(dir);
  issues.push(...corpus.errors);
  const scenarios = corpus.scenarios;
  const seen = new Set();
  const namesById = new Map();

  for (const file of fs.readdirSync(dir).sort()) {
    if (!file.endsWith('.jsonl')) continue;
    const tier = file.slice(0, -'.jsonl'.length);
    if (!EVAL_TIERS.includes(tier)) {
      issues.push(`${file}: 文件名必须是 <tier>.jsonl（未知 tier：${tier}）`);
      continue;
    }
    const full = path.join(dir, file);
    const lines = fs.readFileSync(full, 'utf8').split('\n');
    for (const [index, line] of lines.entries()) {
      const text = line.trim();
      if (!text || text.startsWith('#') || text.startsWith('//')) continue;
      const where = `${file}:${index + 1}`;
      if (Buffer.byteLength(text, 'utf8') > MAX_SCENARIO_BYTES) issues.push(`${where}: 单行场景超过 ${MAX_SCENARIO_BYTES} 字节`);
      let scenario;
      try {
        scenario = JSON.parse(text);
      } catch {
        // loadCorpus 已报告 JSON 解析错误；解析不了就做不了字段级 PII 扫描，直接交给 schema 报错。
        continue;
      }
      if (!scenario || typeof scenario !== 'object') continue;
      for (const [at, value] of collectStrings(scenario, '')) issues.push(...scanPii(value, `${where} ${at}`));
      if (scenario.tier !== tier) issues.push(`${where}: tier=${JSON.stringify(scenario.tier)} 与文件名 ${file} 不一致`);
      issues.push(...checkIdentity(scenario, where));
      if (seen.has(scenario.id)) issues.push(`${where}: 场景 id 重复：${scenario.id}`);
      seen.add(scenario.id);
      const name = String(scenario.session?.senderName ?? '');
      const sender = String(scenario.session?.senderId ?? '');
      if (sender && name) {
        const known = namesById.get(sender);
        if (known && known !== name) issues.push(`${where}: senderId ${sender} 的 senderName 前后不一致（${known} vs ${name}）`);
        else namesById.set(sender, name);
      }
      if (perTier[scenario.tier] !== undefined) perTier[scenario.tier] += 1;
    }
  }

  for (const tier of EVAL_TIERS) {
    const min = TIER_MIN[tier];
    if (perTier[tier] < min) issues.push(`tier ${tier} 只有 ${perTier[tier]} 个场景，至少需要 ${min} 个`);
  }
  if (scenarios.length < TOTAL_MIN) issues.push(`语料共 ${scenarios.length} 个场景，至少需要 ${TOTAL_MIN} 个`);
  return { scenarios, issues, perTier };
}

/** 把真实文本中可识别身份的部分替换为占位符（幂等，可重复执行）。 */
function sanitizeText(raw) {
  let text = String(raw ?? '');
  // 形如 `[123456|昵称]: 正文` 的 @ 前缀整体删除，只保留正文语义。
  text = text.replace(/^\s*\[\d{5,12}\s*\|[^\]]*\]\s*[:：]?\s*/g, '');
  text = text.replace(/\[\d{5,12}\s*\|[^\]]*\]/g, '[用户]');
  // 合并转发/引用消息里的 QQ 号与昵称只保留事件语义。
  text = text.replace(/\[QQ事件:[^\]]*\]/g, '[系统事件]');
  text = text.replace(/\[引用消息[^\]]*\]/g, '[引用]');
  // 手机 / 邮箱 / 链接 / 裸数字串统一占位。
  text = text.replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, '<PHONE>');
  text = text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<EMAIL>');
  text = text.replace(/https?:\/\/\S+/gi, '<URL>');
  text = text.replace(/www\.[A-Za-z0-9.-]+/gi, '<URL>');
  text = text.replace(/(?<!\d)\d{5,12}(?!\d)/g, '<NUM>');
  return text.replace(/\s+/g, ' ').trim().slice(0, 500);
}

/** 真实会话号 → 稳定占位（按首次出现顺序编号，保证同一份库重复导出结果一致）。 */
function buildSessionMap(rows) {
  const userMap = new Map();
  const groupMap = new Map();
  for (const row of rows) {
    const raw = String(row.session_id);
    const match = /^(group|private):(.+)$/.exec(raw);
    if (!match) continue;
    const [, kind, id] = match;
    const map = kind === 'group' ? groupMap : userMap;
    if (!map.has(id)) map.set(id, `${kind === 'group' ? 'g' : 'u'}${String(map.size + 1).padStart(2, '0')}`);
  }
  return { userMap, groupMap };
}

/**
 * 从 data/memory.db 导出脱敏 replay 素材；返回候选行数组。
 *
 * 只导出用户侧文本：群友/第三方昵称常出现在模型回复里，无法用正则可靠识别，导出侧一律
 * 不带模型回复（llmScript 由人工按语义重写），从源头上避免昵称泄漏。
 */
async function exportReplayCandidates(dbPath, limit) {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    throw new Error('当前 Node 不支持 node:sqlite（需要 Node >= 22.13）；请用 --check 或在支持的 Node 上导出');
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db
      .prepare("SELECT id, session_id, role, content, created_at FROM conversation_messages WHERE role = 'user' ORDER BY id")
      .all();
    const { userMap, groupMap } = buildSessionMap(rows);
    const sessions = new Map();
    for (const row of rows) {
      const text = sanitizeText(row.content);
      if (!text) continue;
      const rawSession = String(row.session_id);
      const isGroup = rawSession.startsWith('group:');
      const rawId = rawSession.replace(/^(group|private):/, '');
      let session;
      let sessionId;
      if (isGroup) {
        if (!groupMap.has(rawId)) continue;
        const groupId = groupMap.get(rawId);
        sessionId = `group:${groupId}`;
        session = { platform: 'qq', chatType: 'group', sessionId, groupId, senderId: 'u01', senderName: '群友A' };
      } else {
        if (!userMap.has(rawId)) continue;
        const senderId = userMap.get(rawId);
        sessionId = `private:${senderId}`;
        session = { platform: 'qq', chatType: 'private', sessionId, senderId, senderName: '群友A' };
      }
      if (!sessions.has(sessionId)) {
        if (sessions.size >= limit) continue;
        sessions.set(sessionId, { version: 1, session, turns: [], notes: '自动导出：仅保留用户侧语义并已脱敏；人工重写 llmScript 后再提交为场景。' });
      }
      sessions.get(sessionId).turns.push({ role: 'user', text });
    }
    return { candidates: [...sessions.values()], rows: rows.length };
  } finally {
    db.close();
  }
}

function summarize(perTier) {
  return EVAL_TIERS.map((tier) => `${tier}=${perTier[tier] ?? 0}`).join(' ');
}

function runCheck(dir = CORPUS_DIR) {
  const { scenarios, issues, perTier } = validateCorpus(dir);
  if (issues.length > 0) {
    console.error(`[eval-export] ✗ 语料校验失败（${issues.length} 个问题）：`);
    for (const issue of issues.slice(0, 50)) console.error(`  - ${issue}`);
    if (issues.length > 50) console.error(`  ... 其余 ${issues.length - 50} 个问题省略`);
    process.exit(1);
  }
  console.log(`[eval-export] ✓ 语料合法：${scenarios.length} 个场景（${summarize(perTier)}）`);
  console.log('[eval-export] ✓ 无 PII、无 data/ 路径、id 唯一、tier 分布与 llmScript/expect 检查通过');
}

async function runExport(opts) {
  const outDir = path.resolve(ROOT, opts.out);
  fs.mkdirSync(outDir, { recursive: true });

  // 1) 校验并合并当前语料：导出物必须来自合法语料。
  const { scenarios, issues, perTier } = validateCorpus();
  if (issues.length > 0) {
    console.error(`[eval-export] ✗ 当前语料不合法，拒绝导出（${issues.length} 个问题）：`);
    for (const issue of issues.slice(0, 20)) console.error(`  - ${issue}`);
    process.exit(1);
  }
  const corpusFile = path.join(outDir, 'corpus.jsonl');
  fs.writeFileSync(corpusFile, scenarios.map((scenario) => JSON.stringify(scenario)).join('\n') + '\n');

  // 2) 从真实库导出脱敏 replay 素材（仅本地有 data/memory.db 时）。
  let exported = 0;
  let rows = 0;
  const candidatesFile = path.join(outDir, 'replay-candidates.jsonl');
  if (fs.existsSync(opts.source)) {
    const result = await exportReplayCandidates(opts.source, opts.limit);
    exported = result.candidates.length;
    rows = result.rows;
    fs.writeFileSync(candidatesFile, result.candidates.map((item) => JSON.stringify(item)).join('\n') + '\n');
  } else {
    fs.writeFileSync(candidatesFile, '');
    console.warn(`[eval-export] ! 未找到 ${path.relative(ROOT, opts.source)}，跳过 replay 素材导出（仅导出已提交语料）`);
  }

  const summary = {
    version: 1,
    scenarios: scenarios.length,
    tiers: perTier,
    replayCandidates: exported,
    sourceRows: rows,
  };
  fs.writeFileSync(path.join(outDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  console.log(`[eval-export] ✓ 已导出 ${path.relative(ROOT, outDir) || '.'}：`);
  console.log(`  - corpus.jsonl：${scenarios.length} 个场景（${summarize(perTier)}）`);
  if (rows > 0) console.log(`  - replay-candidates.jsonl：来自 ${rows} 条真实消息，脱敏为 ${exported} 段会话`);
  console.log('  - summary.json：导出统计');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('用法：node scripts/eval-export.mjs --check [--dir=eval/corpus]');
    console.log('      node scripts/eval-export.mjs --out=<dir> [--source=<db>] [--limit=<n>]');
    return;
  }
  if (!opts.check && !opts.out) fail('需要 --check 或 --out=<dir> 之一（--help 查看用法）', 2);
  if (opts.check) runCheck(opts.dir);
  else await runExport(opts);
}

await main();
