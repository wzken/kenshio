#!/usr/bin/env node
/**
 * 防漏审计：网页上看得见的每个开关，背后都必须有真实运行代码。
 *
 * 三项检查（零依赖，CI 与本地一致）：
 * 1. SystemSettings 的每个字段，除定义/HTTP 装配层外，在 src/ 或 plugins/ 至少有一处消费；
 * 2. ModelTaskRole 的每个角色，在运行时源码（排除类型定义、WebUI 配置与目录配置）至少有一处真实使用；
 * 3. web/src/views/** 下不存在 0 引用的孤儿组件文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const failures = [];

function walk(dir, ext, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === 'data' || entry.name.startsWith('.')) continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(abs, ext, out);
    else if (entry.isFile() && ext.some((suffix) => entry.name.endsWith(suffix))) out.push(abs);
  }
  return out;
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/^\s*\/\/.*$/gm, ' ');
}

function rel(abs) {
  return path.relative(ROOT, abs).split(path.sep).join('/');
}

// ---------------------------------------------------------------------------
// 1. SystemSettings fields
// ---------------------------------------------------------------------------
const settingsFile = path.join(ROOT, 'src/plugins/webui/system-settings.ts');
const settingsSource = fs.readFileSync(settingsFile, 'utf8');
const settingsBlock = /export interface SystemSettings \{([\s\S]*?)\n\}/.exec(settingsSource)?.[1] ?? '';
const settingsFields = [...settingsBlock.matchAll(/^\s*([A-Za-z_]\w*)\??:/gm)].map((match) => match[1]);
const settingsConsumers = walk(path.join(ROOT, 'src'), ['.ts'])
  .concat(walk(path.join(ROOT, 'plugins'), ['.ts']))
  .filter((file) => {
    const relative = rel(file);
    return relative !== 'src/plugins/webui/system-settings.ts'
      && relative !== 'src/plugins/webui/console-routes.ts';
  });
const settingsText = settingsConsumers.map((file) => stripComments(fs.readFileSync(file, 'utf8'))).join('\n');
for (const field of settingsFields) {
  const re = new RegExp(`\\b${field}\\b`);
  if (!re.test(settingsText)) failures.push(`SystemSettings.${field}: src/ 与 plugins/ 中没有真实消费（只有定义/HTTP 装配）`);
}

// ---------------------------------------------------------------------------
// 2. ModelTaskRole roles
// ---------------------------------------------------------------------------
const contracts = fs.readFileSync(path.join(ROOT, 'src/contracts.ts'), 'utf8');
const roleBlock = /export type ModelTaskRole =([\s\S]*?);/.exec(contracts)?.[1] ?? '';
const roles = [...roleBlock.matchAll(/'([a-z_]+)'/g)].map((match) => match[1]);
const runtimeRoots = ['src/engine', 'src/runtime', 'src/ledger', 'src/plugins', 'plugins'];
const runtimeFiles = [];
for (const root of runtimeRoots) {
  for (const file of walk(path.join(ROOT, root), ['.ts'])) {
    const relative = rel(file);
    if (relative.startsWith('src/plugins/webui/')) continue; // WebUI 配置/展示层不算运行期调用
    runtimeFiles.push(file);
  }
}
const runtimeText = runtimeFiles.map((file) => stripComments(fs.readFileSync(file, 'utf8'))).join('\n');
for (const role of roles) {
  if (!new RegExp(`['"]${role}['"]`).test(runtimeText)) {
    failures.push(`ModelTaskRole.${role}: 运行期源码中没有真实调用或路由消费（疑似空壳角色）`);
  }
}

// ---------------------------------------------------------------------------
// 3. Orphan view components
// ---------------------------------------------------------------------------
const webSrc = path.join(ROOT, 'web/src');
const viewFiles = walk(path.join(webSrc, 'views'), ['.tsx']);
const allWebFiles = walk(webSrc, ['.ts', '.tsx']);
for (const view of viewFiles) {
  const name = path.basename(view, '.tsx');
  if (name === 'index') continue;
  let referenced = false;
  for (const file of allWebFiles) {
    if (file === view) continue;
    const source = fs.readFileSync(file, 'utf8');
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`from\\s+['"][^'"]*/${escaped}['"]`).test(source)
      || new RegExp(`import\\(\\s*['"][^'"]*/${escaped}['"]\\s*\\)`).test(source)
      || new RegExp(`from\\s+['"]\\./${escaped}['"]`).test(source)) {
      referenced = true;
      break;
    }
  }
  if (!referenced) failures.push(`views/${name}.tsx: 0 引用（孤儿组件，未被任何 web/src 文件导入）`);
}

if (failures.length > 0) {
  console.error(`[dead-wiring] 发现 ${failures.length} 处孤儿接线：`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log(
  `[dead-wiring] 通过：SystemSettings ${settingsFields.length}/${settingsFields.length} 有消费 · `
  + `ModelTaskRole ${roles.length}/${roles.length} 有运行期调用 · views ${viewFiles.length - 1} 个组件 0 孤儿`,
);
