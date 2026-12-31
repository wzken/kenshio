#!/usr/bin/env node
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createKernel } from '../src/kernel.ts';
import { bundles } from '../src/shared/bundles.ts';
import { buildPackages } from './pack-plugins.mjs';

// Use a fresh local root inside this Node package so #kenshio/sdk resolves normally.
const cache = fileURLToPath(new URL('../data/cache/', import.meta.url));
fs.mkdirSync(cache, { recursive: true });
const base = fs.realpathSync(cache);
const rootDir = fs.mkdtempSync(path.join(base, 'package-smoke-'));
const start = () => createKernel({ rootDir, webuiListen: false, webuiPassword: 'offline-fixture-only', registerSignalHandlers: false, loadUserPlugins: true });
let ctx;
try {
  const packages = await buildPackages();
  ctx = await start();
  for (const [id, bytes] of packages) {
    const { token, sha256, permissions } = await ctx.pluginManager.inspectPackage({ source: 'zip', base64: Buffer.from(bytes).toString('base64') });
    const result = await ctx.pluginManager.installPackage({ token, sha256, permissions, trustInProcess: true });
    assert.deepEqual(result, { ok: true, id, enabled: false });
    await ctx.pluginManager.setEnabled(id, true);
  }
  function verify(instance) {
    const list = instance.pluginManager.list();
    assert.equal(list.length, packages.size);
    assert.deepEqual(list.filter(item => item.status !== 'running'), []);
    const names = [...instance.registry.values()].map(runtime => runtime.name);
    for (const id of bundles.flatMap(group => group.modules)) {
      assert.equal(names.filter(name => name === id).length, 1, `Missing or duplicate module: ${id}`);
    }
  }
  verify(ctx);
  const member = 'ext-subagent/index.ts';
  const fields = ['backgroundTimeoutMs'];
  await ctx.pluginManager.patchConfigFields(member, { backgroundTimeoutMs: 155000 }, ctx.pluginManager.getConfigFields(member, fields));
  assert.deepEqual(ctx.pluginManager.getConfigFields(member, fields), { backgroundTimeoutMs: 155000 });
  await assert.rejects(ctx.pluginManager.patchConfigFields(member, { backgroundTimeoutMs: 200000 }, {}), /配置已变更/);
  const tools = () => ctx.pipeline.listTools().map(t => `${t.plugin}:${t.name}`).sort();
  const active = tools();
  await ctx.pluginManager.setEnabled('suite-qq', false);
  assert.ok(tools().length < active.length);
  await ctx.pluginManager.setEnabled('suite-qq', true);
  assert.deepEqual(tools(), active);
  await ctx.fiber.dispose();
  ctx = await start();
  verify(ctx);
  assert.deepEqual(ctx.pluginManager.getConfigFields(member, fields), { backgroundTimeoutMs: 155000 });
  assert.deepEqual(tools(), active);
  console.log(`Verified ${packages.size} archives, ${active.length} tools, independent toggle and cold restart.`);
} finally {
  await ctx?.fiber.dispose();
  assert.equal(fs.realpathSync(rootDir), rootDir);
  assert.equal(path.dirname(rootDir), base);
  assert.ok(path.basename(rootDir).startsWith('package-smoke-'));
  fs.rmSync(rootDir, { recursive: true, force: true });
}
