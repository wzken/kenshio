#!/usr/bin/env node
/**
 * L3 实体归一 CLI（M2.4）。
 *
 * 用法：
 *   node scripts/memory-normalize.mjs --dry-run [--db=<path>] [--limit=<n>]
 *   node scripts/memory-normalize.mjs --apply   [--db=<path>] [--limit=<n>]
 *
 * 默认即 dry-run：用只读连接只统计、不写库；只有 --apply 才以可写连接落盘。
 * 默认库为 data/memory.db；--db 指向离线副本、--limit 分批处理（两者都只影响本次运行）。
 *
 * 归一化语义见 plugins/memory-iris/entity-normalize.ts：别名只在同 scope_key + visibility
 * 内映射（隐私墙），映射后合并重复边（保留 valid_at 最新、access_count 累加），自环软失效。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_DB = path.join(ROOT, 'data', 'memory.db');
const NORMALIZE_MODULE = path.join(ROOT, 'plugins', 'memory-iris', 'entity-normalize.ts');

function fail(message, code = 1) {
  console.error(`[memory-normalize] ${message}`);
  process.exit(code);
}

function printHelp() {
  console.log(
    [
      'L3 实体归一（把 entity_relations 的昵称端点映射回 uid，并合并重复边/失效自环）',
      '',
      '用法：',
      '  node scripts/memory-normalize.mjs --dry-run   只统计，不写库（默认）',
      '  node scripts/memory-normalize.mjs --apply     写库',
      '',
      '可选：',
      '  --db=<path>    数据库路径（默认 data/memory.db）',
      '  --limit=<n>    本次最多扫描 n 条活跃边（默认全量）',
      '  --help         显示帮助',
    ].join('\n'),
  );
}

function parseArgs(argv) {
  const opts = { apply: false, dryRun: false, db: DEFAULT_DB, limit: 0, help: false };
  for (const arg of argv) {
    if (arg === '--apply') opts.apply = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg.startsWith('--db=')) opts.db = path.resolve(ROOT, arg.slice('--db='.length));
    else if (arg.startsWith('--limit=')) opts.limit = Number(arg.slice('--limit='.length));
    else fail(`未知参数：${arg}（支持 --dry-run、--apply、--db=<path>、--limit=<n>）`, 2);
  }
  if (opts.dryRun && opts.apply) fail('--dry-run 与 --apply 不能同时使用', 2);
  if (opts.limit !== 0 && (!Number.isInteger(opts.limit) || opts.limit <= 0)) fail('--limit 必须是正整数', 2);
  return opts;
}

/** 老库/半升级库缺列时给出可执行的提示，而不是让 SQL 报难懂的 "no such column"。 */
function assertSchema(db) {
  const table = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'entity_relations'")
    .get();
  if (!table) fail('entity_relations 表不存在：目标库不是 memory-iris 的数据库，或尚未初始化');
  const columns = new Set(db.prepare('PRAGMA table_info(entity_relations)').all().map((row) => row.name));
  const missing = ['persona_id', 'access_count'].filter((name) => !columns.has(name));
  if (missing.length > 0) {
    fail(`entity_relations 缺少列 ${missing.join(', ')}：请先启动一次 Bot 完成 memory-iris schema 迁移`);
  }
}

function printStats(stats, apply) {
  console.log(`[memory-normalize] 模式：${apply ? 'apply（可写连接，已落盘）' : 'dry-run（只读连接，不写库）'}`);
  console.log(
    `[memory-normalize] scanned=${stats.scanned} remapped=${stats.remapped} merged=${stats.merged} ` +
      `invalidatedSelfLoops=${stats.invalidatedSelfLoops} ambiguous=${stats.ambiguous}`,
  );
  const changes = stats.remapped + stats.merged + stats.invalidatedSelfLoops;
  if (!apply && changes > 0) console.log('[memory-normalize] 以上为预演结果；确认无误后加 --apply 落盘。');
  if (apply && changes === 0) console.log('[memory-normalize] 图谱已是归一化状态，无改动。');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }
  if (!fs.existsSync(opts.db)) fail(`找不到数据库：${opts.db}（先启动一次 Bot 生成 data/memory.db）`);

  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    fail('当前 Node 不支持 node:sqlite（需要 Node >= 22.13）', 1);
    return;
  }

  const { normalizeEntities } = await import(pathToFileURL(NORMALIZE_MODULE).href);
  // dry-run 硬保证只读：连接层就拒绝写，normalizeEntities 即便误写也会抛错。
  const db = new DatabaseSync(opts.db, opts.apply ? {} : { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    assertSchema(db);
    const stats = normalizeEntities(
      { db },
      { dryRun: !opts.apply, relationLimit: opts.limit > 0 ? opts.limit : undefined },
    );
    printStats(stats, opts.apply);
  } finally {
    db.close();
  }
}

await main();
