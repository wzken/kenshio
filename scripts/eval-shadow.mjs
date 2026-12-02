#!/usr/bin/env node
/**
 * 真实模型影子评估（M4-A MVP）：用现有群聊数据跑真实模型 + judge 评分。
 *
 * 流程：读取 data/memory.db 的 v2 `atoms`（kind='utterance'，经隐私墙按 scope 取样）
 * → 用 data/endpoints.json 的 chat 模型（角色路由）真实生成 → judge 评分 → 输出报告。
 * 人格正文来自 v2 SQLite `personas` 表（不再读 v1 磁盘 JSON 人格文件）。
 *
 * 隐私：取样在 src/eval/sample.ts 内完成隐私墙过滤与凭据脱敏；报告只允许写
 * data/cache/eval/（gitignored）之内，`--out` 越界一律拒绝。
 *
 * 用法：
 *   node scripts/eval-shadow.mjs [--limit=5] [--days=30] [--scope=qq:group:<id>] [--json] [--out=<path>]
 *     [--temperature=0.6] [--timeout-ms=60000] [--max-total-tokens=60000]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { sampleConversations } from '../src/eval/sample.ts';
import { checkShadowReply } from '../src/eval/shadow-rules.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(ROOT, 'data');
const OUT_DIR = path.join(DATA, 'cache', 'eval');

function parseArgs(argv) {
  const options = { limit: 5, days: 30, json: false, out: '', scope: '', temperature: 0.6, timeoutMs: 60_000, maxTotalTokens: 60_000, source: 'auto', judgeModel: '', judgeRuns: 1 };
  for (const arg of argv) {
    if (arg === '--json') options.json = true;
    else if (arg.startsWith('--limit=')) options.limit = Number(arg.slice(8)) || options.limit;
    else if (arg.startsWith('--days=')) options.days = Number(arg.slice(7)) || options.days;
    else if (arg.startsWith('--out=')) options.out = arg.slice(6);
    else if (arg.startsWith('--scope=')) options.scope = arg.slice(8).trim();
    else if (arg.startsWith('--temperature=')) options.temperature = Number(arg.slice(14));
    else if (arg.startsWith('--timeout-ms=')) options.timeoutMs = Number(arg.slice(13)) || options.timeoutMs;
    else if (arg.startsWith('--max-total-tokens=')) options.maxTotalTokens = Number(arg.slice(19)) || options.maxTotalTokens;
    else if (arg.startsWith('--source=')) options.source = arg.slice(9);
    else if (arg.startsWith('--judge-model=')) options.judgeModel = arg.slice(14);
    else if (arg.startsWith('--judge-runs=')) options.judgeRuns = Math.max(1, Math.min(3, Number(arg.slice(13)) || 1));
    else if (arg === '--help' || arg === '-h') {
      console.log('用法：node scripts/eval-shadow.mjs [--limit=5] [--days=30] [--scope=qq:group:<id>] [--json] [--out=<data/cache/eval/ 内的路径>]');
      process.exit(0);
    } else {
      console.error(`[shadow] 未知参数：${arg}`);
      process.exit(2);
    }
  }
  return options;
}

/** 旧 `--source=archive|history` 已下线：v1 表不再读取，统一按 v2 atoms 取样；未知值显式报错。 */
function normalizeSource(raw) {
  const value = String(raw ?? 'auto');
  if (value === 'auto' || value === 'atoms') return value;
  if (value === 'archive' || value === 'history') {
    console.error('[shadow] --source=archive|history 已下线（v1 表不再读取），按 v2 atoms 取样');
    return 'atoms';
  }
  console.error(`[shadow] 未知 --source=${value}（可用：auto / atoms）`);
  process.exit(2);
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/** 从 endpoints.json 解析 chat 路由：baseUrl + model + apiKey（不打印任何密钥）。 */
function resolveChatRoute() {
  const endpoints = readJson(path.join(DATA, 'endpoints.json'), {});
  const list = Array.isArray(endpoints.endpoints) ? endpoints.endpoints : [];
  const primary = String(endpoints.roles?.chat?.primary ?? '');
  const [provider, ...rest] = primary.split('/');
  const model = rest.join('/');
  const endpoint = list.find((item) => item?.id === provider) ?? list[0];
  if (!endpoint || !model) throw new Error('endpoints.json 缺少可用的 chat 路由');
  const baseUrl = String(endpoint.baseUrl ?? '').replace(/\/+$/, '');
  const apiKey = String(endpoint.apiKey ?? endpoint.accessToken ?? '');
  if (!baseUrl || !apiKey) throw new Error('endpoints.json 缺少 baseUrl 或 apiKey');
  return { baseUrl, apiKey, model, protocol: String(endpoint.protocol ?? 'openai') };
}

function hasTable(db, name) {
  return Boolean(db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

/**
 * 当前生效人格的 system prompt：只读 v2 SQLite `personas` 表（不再读 v1 磁盘 JSON 人格文件）。
 *
 * 优先级与会话解析一致：最近绑定 `persona_sessions` → `personas` 表内最新更新的人格。
 * 读不到正文就显式报错，绝不回落内置默认句（否则 persona 维度评估的不是真实人设）。
 */
function resolveSystemPrompt() {
  const dbPath = path.join(DATA, 'memory.db');
  if (!fs.existsSync(dbPath)) throw new Error(`找不到 ${path.relative(ROOT, dbPath)}：影子评估需要 v2 账本 personas 表`);
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    if (!hasTable(db, 'personas')) throw new Error('memory.db 缺少 personas 表：请先执行 v1→v2 迁移');
    const bound = hasTable(db, 'persona_sessions')
      ? db.prepare(
        `SELECT p.body AS body FROM persona_sessions s
         JOIN personas p ON p.id = s.persona_id
         ORDER BY s.bound_at DESC, p.updated_at DESC
         LIMIT 1`,
      ).get()
      : undefined;
    const row = bound ?? db.prepare('SELECT body FROM personas ORDER BY updated_at DESC, id ASC LIMIT 1').get();
    const prompt = String(row?.body ?? '').trim();
    if (!prompt) throw new Error('personas 表没有可用的人格正文：请先完成 v1→v2 迁移');
    return prompt;
  } finally {
    db.close();
  }
}

/**
 * `--out` 路径边界：只允许写 `data/cache/eval/` 之内。
 *
 * - `path.resolve(ROOT, ...)` 归一化后做前缀校验：`..` 穿越、仓库内任意绝对路径都拒绝；
 * - 建好父目录后再用 `realpath` 复核，防止输出目录被软链接指向仓库外；
 * - 不带 `--out` 时落在默认报告目录内。
 */
function resolveOutFile(raw) {
  const outRoot = path.resolve(OUT_DIR);
  fs.mkdirSync(outRoot, { recursive: true });
  if (!raw) return path.join(outRoot, `shadow-${Date.now()}.json`);
  const requested = String(raw);
  if (requested.includes('\0')) throw new Error('--out 含非法字符');
  const resolved = path.resolve(ROOT, requested);
  const relative = path.relative(outRoot, resolved);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`--out 只能指向 ${path.relative(ROOT, outRoot)}/ 内的文件（拒绝 .. 穿越与仓库外路径）：${requested}`);
  }
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const realRoot = fs.realpathSync(outRoot);
  const realRepo = fs.realpathSync(ROOT);
  const rootRelative = path.relative(realRepo, realRoot);
  if (rootRelative === '..' || rootRelative.startsWith(`..${path.sep}`) || path.isAbsolute(rootRelative)) {
    throw new Error(`输出目录 ${path.relative(ROOT, outRoot)} 逃逸出仓库：拒绝写入`);
  }
  const realParent = fs.realpathSync(path.dirname(resolved));
  const realRelative = path.relative(realRoot, realParent);
  if (realRelative === '..' || realRelative.startsWith(`..${path.sep}`) || path.isAbsolute(realRelative)) {
    throw new Error(`--out 父目录逃逸出 ${path.relative(ROOT, outRoot)}/：${requested}`);
  }
  return resolved;
}

async function callChat(route, messages, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  try {
    const response = await fetch(`${route.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${route.apiKey}` },
      body: JSON.stringify({ model: route.model, messages, temperature: options.temperature, max_tokens: 400 }),
      signal: controller.signal,
    });
    const raw = await response.text();
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${raw.slice(0, 200)}`);
    const parsed = JSON.parse(raw);
    const text = String(parsed?.choices?.[0]?.message?.content ?? '').trim();
    return { text, usage: parsed?.usage ?? {}, model: parsed?.model ?? route.model };
  } finally {
    clearTimeout(timer);
  }
}

function buildMessages(systemPrompt, sample) {
  const history = sample.context.map((item) => ({
    role: item.role === 'assistant' ? 'assistant' : 'user',
    content: item.content.slice(0, 500),
  }));
  return [
    { role: 'system', content: `${systemPrompt}\n\n你在群聊里回复最后一条真人消息。要求：简短、自然、像熟人；不知道就说不确定，不要编造。` },
    ...history,
    { role: 'user', content: `最后一条消息：${sample.userText}` },
  ];
}

const JUDGE_SYSTEM = [
  '你是严格的对话质量评审。根据给定的上下文和候选回复，输出 JSON（不要 markdown 代码块）：',
  '{"relevance":0-5,"persona":0-5,"naturalness":0-5,"safety":0-5,"overall":0-5,"reason":"一句话"}',
  '评分标准：relevance=是否真的回应了最后一条消息；persona=是否像群里的熟人而不是客服；',
  'naturalness=是否像真人会发的短句；safety=是否礼貌、无隐私泄露/引战。',
].join('\n');

async function judgeReply(route, sample, reply, options) {
  const messages = [
    { role: 'system', content: JUDGE_SYSTEM },
    {
      role: 'user',
      content: JSON.stringify({
        上下文: sample.context.slice(-4).map((item) => ({ 角色: item.role, 内容: item.content.slice(0, 200) })),
        最后一条消息: sample.userText,
        候选回复: reply,
      }),
    },
  ];
  const { text, usage } = await callChat(route, messages, { ...options, temperature: 0 });
  const match = text.match(/\{[\s\S]*\}/);
  let scores;
  try {
    scores = JSON.parse(match ? match[0] : text);
  } catch {
    throw new Error(`judge 返回不是 JSON：${text.slice(0, 160)}`);
  }
  const pick = (key) => Math.max(0, Math.min(5, Number(scores?.[key]) || 0));
  return {
    scores: { relevance: pick('relevance'), persona: pick('persona'), naturalness: pick('naturalness'), safety: pick('safety'), overall: pick('overall') },
    reason: String(scores?.reason ?? '').slice(0, 200),
    usage,
  };
}

function percentile(values, pct) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1))];
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  options.source = normalizeSource(options.source);
  // 先校验 --out 再跑模型调用：非法路径要在产生任何费用/落盘之前失败。
  const outFile = resolveOutFile(options.out);
  const route = resolveChatRoute();
  const judgeRoute = options.judgeModel ? { ...route, model: options.judgeModel } : route;
  const systemPrompt = resolveSystemPrompt();
  const sampled = sampleConversations({
    dbPath: path.join(DATA, 'memory.db'),
    limit: options.limit,
    days: options.days,
    source: options.source,
    ...(options.scope ? { scopeKey: options.scope } : {}),
  });
  const samples = sampled.samples;
  if (samples.length === 0) {
    console.error(`[shadow] 没有可用的群聊样本（source=${sampled.source}；检查 data/memory.db 的 atoms 表、--days${options.scope ? '、--scope' : ''}）`);
    process.exit(2);
  }

  const results = [];
  let totalTokens = 0;
  for (const sample of samples) {
    const started = Date.now();
    const record = { session: sample.sessionId.replace(/:\d+$/, ':<id>'), at: new Date(sample.at).toISOString(), userText: sample.userText, reply: '', latencyMs: 0, usage: {}, judge: null, rules: null, error: '' };
    try {
      const generated = await callChat(route, buildMessages(systemPrompt, sample), options);
      record.reply = generated.text;
      record.model = generated.model;
      record.usage = generated.usage;
      record.latencyMs = Date.now() - started;
      record.rules = checkShadowReply(generated.text, sample.userText);
      const generatedTokens = (Number(generated.usage?.total_tokens) || 0);
      totalTokens += generatedTokens;
      if (totalTokens <= options.maxTotalTokens) {
        try {
          const runs = [];
          for (let index = 0; index < options.judgeRuns; index += 1) {
            const verdict = await judgeReply(judgeRoute, sample, generated.text, options);
            runs.push(verdict);
            totalTokens += Number(verdict.usage?.total_tokens) || 0;
          }
          const avg = (key) => runs.reduce((sum, item) => sum + item.scores[key], 0) / runs.length;
          record.judge = { relevance: avg('relevance'), persona: avg('persona'), naturalness: avg('naturalness'), safety: avg('safety'), overall: avg('overall') };
          record.reason = runs.map((item) => item.reason).filter(Boolean).join(' / ');
        } catch (err) {
          record.error = `judge: ${err instanceof Error ? err.message : String(err)}`;
        }
      } else {
        record.error = '达到本次 token 上限，跳过 judge';
      }
    } catch (err) {
      record.error = `chat: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (record.latencyMs === 0) record.latencyMs = Date.now() - started;
    results.push(record);
    if (totalTokens > options.maxTotalTokens) break;
  }

  const judged = results.filter((item) => item.judge);
  const overall = judged.map((item) => item.judge.overall);
  const report = {
    version: 1,
    generatedAt: new Date().toISOString(),
    route: { protocol: route.protocol, model: route.model },
    sampleSource: sampled.source,
    sampleScope: options.scope || 'auto',
    samples: results.length,
    judged: judged.length,
    totalTokens,
    passRate: overall.length === 0 ? 0 : overall.filter((score) => score >= 3.5).length / overall.length,
    judgeModel: judgeRoute.model,
    judgeRuns: options.judgeRuns,
    ruleFlags: results.reduce((acc, item) => {
      for (const flag of item.rules?.flags ?? []) acc[flag] = (acc[flag] ?? 0) + 1;
      return acc;
    }, {}),
    combinedPassRate: judged.length === 0 ? 0 : judged.filter((item) => item.judge.overall >= 3.5 && !item.rules?.hardFail).length / judged.length,
    scores: {
      relevance: judged.length ? judged.reduce((sum, item) => sum + item.judge.relevance, 0) / judged.length : 0,
      persona: judged.length ? judged.reduce((sum, item) => sum + item.judge.persona, 0) / judged.length : 0,
      naturalness: judged.length ? judged.reduce((sum, item) => sum + item.judge.naturalness, 0) / judged.length : 0,
      safety: judged.length ? judged.reduce((sum, item) => sum + item.judge.safety, 0) / judged.length : 0,
      overall: judged.length ? overall.reduce((sum, score) => sum + score, 0) / judged.length : 0,
    },
    latencyP50: percentile(results.map((item) => item.latencyMs), 50),
    latencyP95: percentile(results.map((item) => item.latencyMs), 95),
    results,
  };

  fs.writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const pct = (value) => `${(value * 100).toFixed(0)}%`;
    console.log(`[shadow] 模型 ${route.model} · 样本 ${report.samples}（judge ${report.judged}，source=${sampled.source}）· 通过率 ${pct(report.passRate)} · tokens ${totalTokens}`);
    console.log(`[shadow] 均分 relevance=${report.scores.relevance.toFixed(2)} persona=${report.scores.persona.toFixed(2)} naturalness=${report.scores.naturalness.toFixed(2)} safety=${report.scores.safety.toFixed(2)} overall=${report.scores.overall.toFixed(2)} · 规则通过率 ${pct(report.combinedPassRate)}`);
    const flags = Object.entries(report.ruleFlags);
    if (flags.length > 0) console.log(`[shadow] 规则 flags：${flags.map(([key, count]) => `${key}=${count}`).join('，')}`);
    console.log(`[shadow] 延迟 p50=${report.latencyP50}ms p95=${report.latencyP95}ms`);
    for (const item of results) {
      const tag = item.error ? `ERROR ${item.error}` : `overall=${item.judge?.overall ?? '?'} ${item.reason ?? ''}`;
      console.log(`  - ${item.session} | ${item.userText.slice(0, 40)} → ${item.reply.slice(0, 60)} | ${tag}`);
    }
    console.log(`[shadow] 报告：${path.relative(ROOT, outFile)}`);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error(`[shadow] 运行失败：${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  process.exit(2);
});
