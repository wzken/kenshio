// Only the named sources of the 20 reviewed modules. Never walk plugins/: it
// can also contain private packages, stale copies, caches and symlinks.
import { bundles } from '../src/shared/bundles.ts';

const directories = new Map(Object.entries({
  'ext-cron': ['scheduling'],
  'ext-persona-evolve': ['block'],
  'ext-persona-learn': ['learn', 'sampler'],
  'ext-qq-actions': ['approval', 'defs', 'params', 'permissions', 'target'],
  'ext-qq-sense': ['face-names', 'parser'],
  'ext-research': ['abort', 'budget', 'config', 'evidence', 'ledger', 'providers', 'router', 'routes', 'tools'],
  'ext-subagent': ['background', 'collaboration', 'tool-policy'],
  'ext-webchat': ['history', 'uploads', 'deliveries'],
}));

export const officialModules = new Map();
for (const { id: bundle, modules } of bundles) {
  for (const id of modules) {
    if (!/^(?:ext|tool)-[a-z0-9-]+$/.test(id) || officialModules.has(id)) throw new Error(`Invalid official module: ${id}`);
    const members = directories.get(id);
    const files = members ? ['index', ...members].map(file => `${id}/${file}.ts`) : [`${id}.ts`];
    officialModules.set(id, { bundle, files });
  }
}
if (officialModules.size !== 20) throw new Error('Review the official module allowlist before releasing');
export const officialFiles = [...officialModules.values()].flatMap(module => module.files).sort();
