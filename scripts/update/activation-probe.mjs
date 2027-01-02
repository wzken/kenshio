// Mounted as /app/activation-probe.mjs inside the unprivileged namespace.
// Never import candidate modules into the host updater.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.dirname(fileURLToPath(import.meta.url));
if (process.argv[2] !== '--shadow' || process.cwd() !== rootDir || !process.getuid()) throw new Error('isolated probe only');
const dataDir = path.join(rootDir, 'data');
const build = JSON.parse(fs.readFileSync('build-info.json', 'utf8'));
if (!fs.statSync('data/memory.db').size) throw new Error('missing shadow ledger');
const { createKernel } = await import('./src/kernel.ts');
const { defaultRuntimeProfile } = await import('./src/runtime-profile.ts');
const { defaultMemoryProfile } = await import('./src/memory-profile.ts');
const { assertBackupLedger, LEDGER_SCHEMA_VERSION } = await import('./src/ledger/schema.ts');
const allowed = ['plugin-manager', 'webui', 'platform-runtime', 'media-runtime', 'governance', 'turn-runtime'];
const ctx = await createKernel({
  rootDir, loadUserPlugins: false, registerSignalHandlers: false,
  memoryProfile: defaultMemoryProfile().filter(e => e.plugin.name === 'conversation-core'),
  runtimeProfile: defaultRuntimeProfile({
    dataDir, enableProactive: false, webuiConfig: { rootDir, dataDir, listen: false },
  }).filter(e => allowed.includes(e.plugin.name)),
});
try {
  assertBackupLedger(ctx.storage.db);
  fs.mkdirSync('data/workspaces', { recursive: true });
  fs.mkdtempSync('data/workspaces/.probe-');
  const plugins = ctx.pluginManager.listDetailed().filter(p => p.isCore && p.status === 'running').map(p => p.id);
  const status = { revision: build.revision, version: build.version, ledgerSchema: LEDGER_SCHEMA_VERSION,
    safeMode: ctx.lifecycle.safeMode, uid: process.getuid(), workspace: true, plugins };
  process.stdout.write(`\nKenshioProbe:${JSON.stringify(status)}\n`);
} finally { await ctx.root.fiber.dispose(); }
