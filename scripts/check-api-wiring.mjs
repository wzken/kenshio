#!/usr/bin/env node
/**
 * M5 STUDIO-06：前后端 API 接线门禁。
 *
 * - 扫描 src/studio/** 的 `/api/cognitive/*` 与 `/api/media/*` 路由字面量（全方法，含 PATCH）；
 * - 禁止重复路由，强制 `zombie === 0`（每条路由必须能在 web/src/** 找到真实请求，支持精确路径或含参数模板）；
 * - 不再卡死固定路由数量上限，按实际接线数汇报。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const ROUTE_RE = /method:\s*'(GET|POST|PUT|PATCH|DELETE)',\s*path:\s*'(\/api\/(?:cognitive|media)\/[^']+)'/g;
const WEB_EXT = new Set(['.ts', '.tsx']);

function walk(dir, extSet) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, extSet));
    else if (entry.isFile() && extSet.has(path.extname(entry.name))) out.push(full);
  }
  return out;
}

export function scanStudioRoutes(root = REPO_ROOT) {
  const files = walk(path.join(root, 'src', 'studio'), new Set(['.ts']));
  const routes = [];
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    ROUTE_RE.lastIndex = 0;
    let match;
    while ((match = ROUTE_RE.exec(source)) !== null) {
      routes.push({ method: match[1], path: match[2], file: path.relative(root, file) });
    }
  }
  return routes;
}

function routePattern(routePath) {
  const escaped = routePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const withParams = escaped.replace(/:([A-Za-z0-9_]+)/g, '(?:\\$\\{[^}]+\\}|[^/\'"`\\s]+)');
  return new RegExp(`${withParams}(?=['"\`?#\\s$+]|$)`);
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

export function scanWebSources(root = REPO_ROOT) {
  return walk(path.join(root, 'web', 'src'), WEB_EXT)
    .map((file) => stripComments(fs.readFileSync(file, 'utf8')))
    .join('\n');
}

export function checkApiWiring(root = REPO_ROOT) {
  const routes = scanStudioRoutes(root);
  const webSource = scanWebSources(root);
  const cognitive = routes.filter((route) => route.path.startsWith('/api/cognitive/'));
  const media = routes.filter((route) => route.path.startsWith('/api/media/'));
  const errors = [];
  const seen = new Set();
  for (const route of routes) {
    const key = `${route.method} ${route.path}`;
    if (seen.has(key)) errors.push(`重复路由 ${key}`);
    seen.add(key);
  }
  const missing = [];
  for (const route of routes) {
    if (!routePattern(route.path).test(webSource)) missing.push(`${route.method} ${route.path}`);
  }
  for (const route of missing) errors.push(`僵尸路由（web/src 无真实调用）：${route}`);
  return { routes, cognitive, media, missing, errors, ok: errors.length === 0 };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = checkApiWiring();
  if (process.argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    console.log(`[api-wiring] cognitive=${result.cognitive.length} wired, media=${result.media.length} wired, zombie=${result.missing.length}`);
    for (const error of result.errors) console.error(`  - ${error}`);
  }
  process.exit(result.ok ? 0 : 1);
}
