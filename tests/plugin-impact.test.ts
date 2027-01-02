import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zipSync } from 'fflate';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, onTestFinished, vi } from 'vitest';
import { Context, CONTRACT_VERSION } from '../src/contracts.ts';
import type { PackagePreview } from '../src/plugins/webui/plugin-install.ts';
import * as manager from '../src/plugins/webui/plugin-manager.ts';
import type { RemovalPreview } from '../src/plugins/webui/plugin-removal.ts';
import { inspectPackage, previewRemoval } from '../web/src/views/plugin-packages/installation.ts';

const id = 'impact-test';
const archive = (version: string, permissions: string[]) => ({ source: 'zip', base64: Buffer.from(zipSync({
  'plugin.json': Buffer.from(JSON.stringify({ id, version, permissions, minCoreVersion: CONTRACT_VERSION,
    author: 'Local', description: 'Fixture' })),
  'index.ts': Buffer.from(`export const inject = ['baseService'];
    export async function apply(ctx) {
      ctx.provide('fromPackage', { secret: 'private-service-token', version: '${version}' });
      await ctx.plugin({name: 'child', apply(inner) { inner.provide('fromChild', () => true); }});
    }`),
})).toString('base64') });
const next = () => archive('2', ['same', 'new:write']);
const approve = ({ token, permissions, sha256 }: PackagePreview) => ({ token, permissions, sha256, trustInProcess: true });
const remove = ({ action, token }: RemovalPreview) => ({ token, action, confirmId: id,
  deleteConfig: false, deleteData: false, deleteSnapshots: false });

async function fixture(enabled = true) {
  const parent = fs.realpathSync(os.tmpdir());
  const rootDir = fs.mkdtempSync(path.join(parent, 'kenshio-impact-'));
  const ctx = new Context();
  onTestFinished(async () => {
    await ctx.fiber.dispose();
    if (path.dirname(rootDir) !== parent || fs.realpathSync(rootDir) !== rootDir) throw new Error('Unexpected fixture directory');
    fs.rmSync(rootDir, { recursive: true });
  });
  ctx.provide('baseService', { credential: 'hidden-config' });
  await ctx.plugin(manager, { rootDir, dataDir: path.join(rootDir, 'data') });
  const pm = ctx.pluginManager;
  const first = await pm.inspectPackage(archive('1', ['old:read', 'same']));
  expect(first.impact).toBeUndefined();
  await pm.installPackage(approve(first));
  if (enabled) await pm.setEnabled(id, true);
  return { ctx, pm, dir: path.join(rootDir, 'plugins', id) };
}

it('previews verified declarations and live direct, nested and transitive service consumers without service contents', async () => {
  const { ctx, pm } = await fixture();
  const dependent = await ctx.plugin({ name: 'direct', inject: ['fromPackage', 'fromChild'],
    apply(child) { child.provide('indirect', { private: 'not-for-output' }); } });
  const chained = await ctx.plugin({ name: 'downstream', inject: ['indirect'], apply() {} });
  await ctx.plugin({ name: 'optional', inject: { optional: ['fromPackage'] }, apply() {} });
  await ctx.plugin({ name: 'waiting', inject: ['fromPackage', 'absent'], apply() {} });
  const review = await pm.inspectPackage(next());
  const plan = await pm.previewRemoval(id);
  const services = { currentVersion: '1', provides: ['fromChild', 'fromPackage'], requires: ['baseService'], consumers: [
    { name: 'direct', services: ['fromChild', 'fromPackage'], loading: false },
    { name: 'downstream', services: ['indirect'], loading: false },
  ] };
  expect(review.impact).toEqual({ ...services, addedPermissions: ['new:write'], removedPermissions: ['old:read'] });
  expect(plan.impact).toEqual({ ...services, addedPermissions: [], removedPermissions: ['old:read', 'same'] });
  expect(JSON.stringify([review, plan])).not.toMatch(/private-service-token|hidden-config|not-for-output|scopeIds/);
  expect(ctx.get('fromPackage')).toMatchObject({ version: '1' });
  await pm.installPackage(approve(review));
  expect(ctx.get('fromPackage')).toMatchObject({ version: '2' });
  expect([dependent.state, chained.state]).toEqual(['active', 'active']);
  const fresh = await pm.previewRemoval(id);
  expect(fresh.impact.currentVersion).toBe('2');
  await pm.removePlugin(id, remove(fresh));
  expect([dependent.state, chained.state]).toEqual(['pending', 'pending']);
});

it('rejects one-shot update and removal after a new consumer starts, before teardown or publication', async () => {
  const { ctx, pm, dir } = await fixture();
  const review = await pm.inspectPackage(next());
  const plan = await pm.previewRemoval(id);
  const consumer = await ctx.plugin({ name: 'late', inject: ['fromChild'], apply() {} });
  await expect(pm.installPackage(approve(review))).rejects.toThrow('重新预审');
  await expect(pm.removePlugin(id, remove(plan))).rejects.toThrow('重新预览');
  expect(ctx.get('fromPackage')).toMatchObject({ version: '1' });
  expect(consumer.state).toBe('active');
  expect(fs.existsSync(dir)).toBe(true);
  expect(pm.listSnapshots(id)).toHaveLength(0);
  await consumer.dispose();
  await expect(pm.installPackage(approve(review))).rejects.toThrow('重新预审');
  await expect(pm.removePlugin(id, remove(plan))).rejects.toThrow('重新预览');
});

it('distinguishes same-name replacement and tracks loading consumers without claiming they are active', async () => {
  const { ctx, pm } = await fixture();
  const consumer = { name: 'same', inject: ['fromPackage'], apply() {} };
  const original = await ctx.plugin(consumer);
  const review = await pm.inspectPackage(next());
  const plan = await pm.previewRemoval(id);
  await original.dispose();
  await ctx.plugin(consumer);
  await expect(pm.installPackage(approve(review))).rejects.toThrow('重新预审');
  await expect(pm.removePlugin(id, remove(plan))).rejects.toThrow('重新预览');
  const gate = Promise.withResolvers<void>();
  const starting = ctx.plugin({ name: 'starting', inject: ['fromPackage'], apply() { return gate.promise; } });
  try {
    expect((await pm.previewRemoval(id)).impact.consumers).toContainEqual({ name: 'starting', services: ['fromPackage'], loading: true });
  } finally { gate.resolve(); await starting; }
});

it('checks disk permission changes even with no running instance, and still requires the exact permission order', async () => {
  const { pm, dir } = await fixture(false);
  const review = await pm.inspectPackage(next());
  expect(review.impact).toMatchObject({ currentVersion: '1', addedPermissions: ['new:write'], consumers: [], provides: [] });
  await expect(pm.installPackage({ ...approve(review), permissions: [...review.permissions].reverse() })).rejects.toThrow('权限');
  const again = await pm.inspectPackage(next());
  const file = path.join(dir, 'plugin.json');
  const current = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...current, permissions: [] }));
  await expect(pm.installPackage(approve(again))).rejects.toThrow('重新预审');
  expect(pm.listSnapshots(id)).toHaveLength(0);
});

it('renders the two review summaries safely and rejects malformed impact details from the API', async () => {
  const { ctx, pm } = await fixture();
  await ctx.plugin({ name: 'client<test>', inject: ['fromChild'], apply() {} });
  const review = await pm.inspectPackage(next());
  const plan = await pm.previewRemoval(id);
  const view = '../web/src/views/plugin-packages/ImpactSummary.tsx';
  const { ImpactSummary } = await import(view);
  const update = renderToStaticMarkup(createElement(ImpactSummary, { impact: review.impact, action: 'update' }));
  expect(update).toContain('new:write');
  expect(update).toContain('新增权限声明');
  expect(update).toContain('移除权限声明');
  expect(update).toContain('old:read');
  expect(update).toContain('client&lt;test&gt;');
  expect(update).toContain('预审不运行新代码');
  const uninstall = renderToStaticMarkup(createElement(ImpactSummary, { impact: plan.impact, action: 'uninstall' }));
  expect(uninstall).toContain('移除版本');
  expect(uninstall).not.toContain('新增权限声明');
  const invalid = { ...plan.impact, consumers: [{ name: 'bad', services: null }] };
  const github = { source: 'github', repo: 'example/local', commit: 'a'.repeat(40) } as const;
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(Response.json({ ...review, source: `github:${github.repo}@${github.commit}`, impact: invalid }))
    .mockResolvedValueOnce(Response.json({ ...plan, impact: invalid })));
  try {
    await expect(inspectPackage(github)).rejects.toThrow('预审结果');
    await expect(previewRemoval(pm.listDetailed()[0])).rejects.toThrow('清理范围');
  } finally { vi.unstubAllGlobals(); }
});
