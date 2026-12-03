#!/usr/bin/env node
/**
 * 导出纯净项目源码包（基于 `git archive`，自动剔除 node_modules/、data/、.git/、
 * plugins/.copy-* 与本地密钥/数据库，避免误打 100MB+ 脏包）。
 *
 * 用法：
 *   npm run pack:clean
 *   node scripts/pack-clean.mjs --out ../kenshio-pure.zip --ref HEAD
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const opts = { ref: 'HEAD', out: '', prefix: 'kenshio/' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--ref' && argv[i + 1]) opts.ref = argv[++i];
    else if (arg === '--out' && argv[i + 1]) opts.out = argv[++i];
    else if (arg === '--prefix' && argv[i + 1]) opts.prefix = argv[++i];
  }
  return opts;
}

const { ref, out, prefix } = parseArgs(process.argv.slice(2));
const shortSha = execFileSync('git', ['rev-parse', '--short', ref], {
  cwd: ROOT,
  encoding: 'utf8',
}).trim();
const status = execFileSync('git', ['status', '--porcelain'], {
  cwd: ROOT,
  encoding: 'utf8',
}).trim();
if (status) {
  console.warn('[pack:clean] 提示：工作区存在未提交改动；git archive 只打包已提交的', `${ref} (${shortSha})。`);
}

const defaultName = `kenshio-${shortSha}-pure.zip`;
const target = path.resolve(ROOT, out || path.join('..', defaultName));
fs.mkdirSync(path.dirname(target), { recursive: true });
if (fs.existsSync(target)) fs.rmSync(target, { force: true });

const normalizedPrefix = prefix.endsWith('/') ? prefix : `${prefix}/`;
execFileSync('git', ['archive', '--format=zip', `--prefix=${normalizedPrefix}`, '-o', target, ref], {
  cwd: ROOT,
  stdio: 'inherit',
});

const stat = fs.statSync(target);
const fileCount = execFileSync('git', ['ls-tree', '-r', '--name-only', ref], {
  cwd: ROOT,
  encoding: 'utf8',
})
  .split(/\r?\n/)
  .filter(Boolean).length;

console.log(
  `[pack:clean] 已导出纯净包：${target}（${fileCount} 个文件，${(stat.size / (1024 * 1024)).toFixed(2)} MB，ref=${shortSha}）`,
);
