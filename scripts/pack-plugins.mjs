#!/usr/bin/env node
// Build first-party release packages from a fixed reviewable allowlist, including
// in a source archive with no Git metadata. Never glob an operator's plugins.
// Never import plugin directories supplied to the dashboard or by an operator.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { zipSync } from 'fflate';
import { CONTRACT_VERSION } from '../src/contracts.ts';
import { bundles } from '../src/shared/bundles.ts';
import { packageFields } from '../src/host/modules.ts';
import { readPluginArchive } from '../src/plugins/webui/plugin-archive.ts';
import { parsePackageFiles } from '../src/plugins/webui/plugin-package-schema.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const json = value => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
const permissions = {
  foundation: ['system.maintenance', 'logs.read', 'commands', 'storage', 'webui'],
  conversation: ['webchat', 'commands', 'sessions.manage', 'storage', 'webui'],
  memory: ['persona.learn', 'persona.evolve', 'storage', 'commands', 'webui'],
  media: ['speech.synthesize', 'network', 'commands', 'webui'],
  qq: ['qq.events', 'qq.actions', 'storage', 'network', 'webui'],
  agent: ['jobs', 'workspace', 'sandbox', 'network', 'models', 'commands', 'storage', 'webui'],
  knowledge: ['documents', 'storage', 'models', 'network', 'webui'],
};

export async function buildPackages() {
  const directories = {
    'ext-cron': ['scheduling'],
    'ext-persona-evolve': ['block'],
    'ext-persona-learn': ['learn', 'sampler'],
    'ext-qq-actions': ['approval', 'defs', 'params', 'permissions', 'target'],
    'ext-qq-sense': ['face-names', 'parser'],
    'ext-research': ['abort', 'budget', 'config', 'evidence', 'ledger', 'providers', 'router', 'routes', 'tools'],
    'ext-subagent': ['background', 'collaboration', 'tool-policy'],
    'ext-webchat': ['history', 'uploads', 'deliveries'],
  };
  const result = new Map();
  for (const group of bundles) {
    if (!group.modules.length) continue;
    const modules = [];
    const entries = {};
    const imports = [];
    for (const id of group.modules) {
      const files = directories[id] ? ['index', ...directories[id]].map(file => `${id}/${file}.ts`) : [`${id}.ts`];
      const entry = files[0];
      for (const file of files) {
        const filename = path.join(root, 'plugins', file);
        if (!fs.lstatSync(filename).isFile() || fs.realpathSync(filename) !== filename) throw new Error(`Not a regular file: ${file}`);
        entries[`modules/${file}`] = fs.readFileSync(filename);
      }
      const member = await import(pathToFileURL(path.join(root, 'plugins', entry)).href);
      if (member.packageId !== group.id || member.name !== id) throw new Error(`Mismatched package identity: ${id}`);
      imports.push(`import * as member${modules.length} from './modules/${entry}';`);
      modules.push(member);
    }
    const id = `suite-${group.id}`;
    entries['plugin.json'] = json({ id, version, author: 'Kenshio', minCoreVersion: CONTRACT_VERSION, permissions: permissions[group.id],
      description: `${group.label} · ${modules.map(m => m.schema?.title ?? m.name).join('、')}` });
    entries['_conf_schema.json'] = json({ title: group.label, fields: packageFields(modules) });
    entries['index.ts'] = Buffer.from([
      "import { mountPackage, type Context } from '#kenshio/sdk';", ...imports,
      `export const name = '${id}';`,
      `const members = [${modules.map((_, i) => `member${i}`).join(', ')}];`,
      'export function apply(ctx: Context, config: Record<string, unknown>) { return mountPackage(ctx, members, config); }', '',
    ].join('\n'));
    const bytes = zipSync(entries, { level: 6, mtime: new Date(2020, 0, 1) });
    parsePackageFiles(readPluginArchive(bytes).entries);
    result.set(id, bytes);
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const packages = await buildPackages();
  const destination = path.join(root, 'dist', 'plugins', version);
  fs.mkdirSync(destination, { recursive: true });
  for (const [name, bytes] of packages) {
    fs.writeFileSync(path.join(destination, name + '.zip'), bytes);
    console.log(`${name} · ${bytes.length} bytes`);
  }
}
