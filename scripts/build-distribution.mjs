#!/usr/bin/env node
// Build from a trusted checkout, never from an operator's installed tree.
// No signing credentials, network requests, or imports from plugins/ here.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { versionChannel } from '../src/shared/update.ts';
import { createReleaseZip, MAX_ARCHIVE_ENTRIES, MAX_EXTRACTED_BYTES, sha256Hex } from './build-release.mjs';
import { officialFiles, officialModules } from './official-plugin-files.mjs';

const required = [
  'package.json', 'package-lock.json', 'tsconfig.json', 'boot.mjs', 'boot-state-machine.mjs', 'LICENSE',
  'src/kernel.ts', 'src/contracts.ts', 'src/sdk.ts', 'src/ledger/schema.ts', 'specs/v2-manifest.json',
  'scripts/lock-hash.mjs', 'scripts/fetch-bge-m3.mjs',
];
const archiveOnly = [
  'README.md', 'CHANGELOG.md', 'docker/sandbox/runner.py', 'docker/sandbox/matplotlibrc',
  'scripts/update.mjs', 'scripts/pack-plugins.mjs', 'scripts/official-plugin-files.mjs',
];
const json = value => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);

function regularFile(root, name) {
  const file = path.join(root, name);
  const info = fs.lstatSync(file);
  if (!info.isFile() || info.nlink !== 1 || fs.realpathSync(file) !== file) throw new Error(`Not a regular distribution file: ${name}`);
  if (info.size > 64 * 1024 * 1024) throw new Error(`Distribution file too large: ${name}`);
  return fs.readFileSync(file);
}

function walk(root, dir) {
  const full = path.join(root, dir);
  if (!fs.lstatSync(full).isDirectory()) throw new Error(`Not a directory: ${dir}`);
  return fs.readdirSync(full, { withFileTypes: true }).flatMap(item => {
    const name = `${dir}/${item.name}`;
    if (item.isDirectory()) return walk(root, name);
    if (!item.isFile()) throw new Error(`Unexpected file type: ${name}`);
    return [name];
  });
}

function writeNew(root, name, data) {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data, { flag: 'wx' });
}

// Profile construction reads only declarations, never saved settings. Import
// only our isolated copy, with neither user plugins nor their package.json's.
async function declarations(stage) {
  const load = name => import(/* @vite-ignore */ pathToFileURL(path.join(stage, name)).href);
  const { CONTRACT_VERSION: pluginContract } = await load('src/contracts.ts');
  const { LEDGER_SCHEMA_VERSION: ledgerSchema } = await load('src/ledger/schema.ts');
  const { defaultFoundationProfile } = await load('src/foundation-profile.ts');
  const { defaultMemoryProfile } = await load('src/memory-profile.ts');
  const { defaultRuntimeProfile } = await load('src/runtime-profile.ts');
  const { assertModuleSchema } = await load('src/plugins/webui/plugin-package-schema.ts');
  const core = [
    ...defaultFoundationProfile({ dataDir: '', safeMode: false, registerSignalHandlers: false }),
    ...defaultMemoryProfile(),
    ...defaultRuntimeProfile({ dataDir: '', enableProactive: false, cacheMaxMb: () => 0, webuiConfig: {} }),
  ].map(entry => entry.plugin);
  // The local sandbox is conditionally selected by the build host OS/env.
  if (!core.some(p => p.name === 'local-sandbox')) core.push(await load('src/plugins/local-sandbox.ts'));
  core.push(await load('src/plugins/adapter-onebot/index.ts'), await load('src/plugins/adapter-telegram/index.ts'));
  for (const [id, { files, bundle }] of officialModules) {
    const module = await load(`bundled-plugins/${files[0]}`);
    if (module.name !== id || module.packageId !== bundle) throw new Error(`Mismatched official module: ${id}`);
    core.push(module);
  }
  const schemas = Object.create(null);
  for (const { name, schema } of core) {
    if (!name || Object.hasOwn(schemas, name)) throw new Error(`Invalid or duplicate plugin: ${name}`);
    schemas[name] = schema ? {
      title: schema.title,
      fields: Object.fromEntries(Object.entries(schema.fields).map(([key, { default: _ignored, ...field }]) => [key, field])),
    } : null;
    if (schema) assertModuleSchema(schemas[name]);
  }
  // Host OS and KENSHIO_LOCAL_SANDBOX affect Profile order, not the output.
  return { pluginContract, ledgerSchema, schemas: Object.fromEntries(Object.keys(schemas).sort().map(id => [id, schemas[id]])) };
}

function validateUi(entries) {
  const html = entries.get('public/index.html')?.toString();
  if (!html || !entries.get('public/theme.css')?.length || !/<script\b[^>]*\bsrc="\/assets\/[^"/]+\.js"/.test(html)) {
    throw new Error('Missing built WebUI; run npm run build:ui first');
  }
  for (const [, asset] of html.matchAll(/(?:src|href)="(\/assets\/[^"/]+)"/g)) {
    if (!entries.get(`public${asset}`)?.length) throw new Error(`Missing WebUI asset: ${asset}`);
  }
}

function collect(root, docker, sourceFiles) {
  const entries = new Map();
  const names = new Set(docker ? [...required, ...walk(root, 'src')] : sourceFiles);
  const fixed = docker ? required : [...required, ...archiveOnly];
  for (const name of fixed) if (!names.has(name)) throw new Error(`Missing tracked distribution file: ${name}`);
  for (const name of names) {
    if (fixed.includes(name) || /^(?:src\/(?:[\w-]+\/)*[\w-][\w.-]*\.ts|scripts\/(?:[\w-]+\/)*[\w-][\w.-]*\.mjs)$/.test(name)) {
      entries.set(name, regularFile(root, name));
    }
  }
  for (const name of officialFiles) {
    const source = `plugins/${name}`;
    if (!docker && !names.has(source)) throw new Error(`Not a tracked official source: ${name}`);
    entries.set(`bundled-plugins/${name}`, regularFile(root, source));
  }
  for (const name of walk(root, 'public')) {
    if (!/^public\/(?:index\.html|theme\.css|assets\/[\w-][\w.-]*\.(?:js|css))$/.test(name)) throw new Error(`Unexpected WebUI file: ${name}`);
    entries.set(name, regularFile(root, name));
  }
  validateUi(entries);
  return entries;
}

export async function buildDistribution(options = {}) {
  const root = fs.realpathSync(options.root ?? process.cwd());
  const { docker = false, tag, slim, full } = options;
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  const revision = options.revision ?? (docker ? null : git('rev-parse', 'HEAD').trim());
  if (!(docker && revision === null) && !/^[0-9a-f]{40}$/.test(revision)) throw new Error('Expected a full Git SHA');
  const images = {};
  for (const [target, image] of Object.entries({ slim, full })) {
    if (image === undefined) continue;
    if (!/^ghcr\.io\/wzken\/kenshio@sha256:[a-f0-9]{64}$/.test(image)) throw new Error(`Invalid ${target} image digest`);
    images[target] = image;
  }
  const out = path.resolve(options.out ?? path.join(root, 'dist', docker ? 'runtime' : 'distribution'));
  if (options.buildUi) execFileSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--config', 'web/vite.config.ts'], { cwd: root, stdio: 'inherit' });
  const tracked = docker ? undefined : options.sourceFiles ?? git('ls-files', '-z').split('\0').filter(Boolean);
  const entries = collect(root, docker, tracked);
  const pkg = JSON.parse(entries.get('package.json'));
  const lock = JSON.parse(entries.get('package-lock.json'));
  const { version } = pkg;
  const channel = typeof version === 'string' && versionChannel(version);
  if (pkg.name !== 'kenshio' || !channel || (tag !== undefined && tag !== `v${version}`)) throw new Error('Invalid package version or mismatched tag');
  if (lock.version !== version || lock.packages?.['']?.version !== version) throw new Error('Package lock version mismatch');
  const nodeMinimum = /^>=(\d+\.\d+\.\d+)$/.exec(pkg.engines?.node)?.[1];
  if (!nodeMinimum || versionChannel(nodeMinimum) !== 'stable') throw new Error('Missing minimum Node.js version');

  const temp = fs.mkdtempSync(path.join(root, '.distribution-'));
  let metadata;
  try {
    for (const [name, data] of entries) writeNew(temp, name, data);
    metadata = await declarations(temp);
  } finally {
    if (fs.realpathSync(temp) !== temp || path.dirname(temp) !== root) throw new Error('Unsafe staging directory');
    fs.rmSync(temp, { recursive: true });
  }
  const { ledgerSchema, pluginContract, schemas } = metadata;
  entries.set('config-schemas.json', json(schemas));
  const files = Object.fromEntries([...entries.keys()].sort().map(name => [name, sha256Hex(entries.get(name))]));
  const bundledFiles = Object.fromEntries(officialFiles.map(name => [name, files[`bundled-plugins/${name}`]]));
  const build = { formatVersion: 1, version, revision, channel, ledgerSchema, pluginContract, nodeMinimum,
    distribution: docker ? 'docker' : 'archive', bundledFiles, files };
  entries.set('build-info.json', json(build));
  if (docker) {
    if (fs.existsSync(out)) throw new Error('Docker output directory must be new');
    for (const [name, data] of entries) writeNew(out, name, data);
    return build;
  }
  const paths = [...entries.keys()].sort();
  if (paths.length > MAX_ARCHIVE_ENTRIES || paths.reduce((total, name) => total + entries.get(name).length, 0) > MAX_EXTRACTED_BYTES) {
    throw new Error('Distribution exceeds archive limits');
  }
  const bytes = createReleaseZip(paths.map(name => ({ path: `kenshio/${name}`, data: entries.get(name) })));
  if (bytes.length > 128 * 1024 * 1024) throw new Error('Distribution exceeds download limit');
  const archive = { name: `Kenshio-v${version}-full.zip`, bytes: bytes.length, sha256: sha256Hex(bytes) };
  const manifest = { formatVersion: 1, repository: 'wzken/kenshio', build, archive };
  if (Object.keys(images).length) manifest.images = images;
  // Never replace a signed manifest or leave a stale signature next to it.
  if (fs.existsSync(out) && fs.readdirSync(out).length) throw new Error('Use an empty distribution output directory');
  writeNew(out, archive.name, bytes);
  writeNew(out, 'kenshio-update.json', json(manifest));
  writeNew(out, 'SHA256SUMS', `${archive.sha256}  ${archive.name}\n`);
  return manifest;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: {
    'build-ui': { type: 'boolean' }, docker: { type: 'boolean' }, out: { type: 'string' },
    revision: { type: 'string' }, tag: { type: 'string' }, slim: { type: 'string' }, full: { type: 'string' },
  } });
  const result = await buildDistribution({ ...values, buildUi: values['build-ui'] });
  console.log(result.archive ?? `Docker runtime ${result.version}`);
}
